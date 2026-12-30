# Handoff: upgrade `shade_pool` on devnet to v2 (user reserve positions)

> **Status 2026-12-29: steps 1–7 are done. Devnet runs v2.** The upgrade landed on 2026-12-25 at 20:26 UTC. The devnet suite passed on 2026-12-26 (13 passing, 2 pending, fifth run). The app round trip (12-26 to 12-27) and one live agent swap settled by the keeper (12-28) succeeded. The deploy wallet's top-up went back to Phantom on 2026-12-29. A check on 2026-12-29 found the deployed program byte-identical to `target/devnet/shade_pool.so`, the five comp defs pinning the release's hashes, and the app pool's vaults reconciling exactly across all 57 transactions since 12-28. The localnet suite passed again that day with a new revoke test: 14 passing, 2 persist-only pending, escape hatch included. What's left is in [§ Still to test](#still-to-test). Checks for the curve pools, on devnet since 2026-12-29, are in [§ Curve pools: still to test](#curve-pools-still-to-test). The steps below are kept as the record of how it was done.

_Written 2026-12-25, when devnet still ran **v1**. v2 is built and passes on localnet (41 Rust unit tests on both builds; localnet suite 13 passing, 2 persist-only pending; `pnpm typecheck`, `pnpm lint` and `pnpm test` clean). The on-chain figures below were read from devnet on 2026-12-25. Read them again before acting._

What v2 is: [solana/pool/README.md](../solana/pool/README.md) § Reserve shares, and the plan's "Decisions (2026-12-25)" in [handoff-confidential-swap-pool.md](handoff-confidential-swap-pool.md). How the suite runs on devnet (fixtures, give-back, Pyth posting): [handoff-shade-pool-devnet-run.md](handoff-shade-pool-devnet-run.md) and the README's § Real clusters.

## Rules

- **Ask before every devnet spend, and state the cost first.** Each numbered step below that spends SOL needs its own yes (memory `conserve-devnet-sol`).
- **Ask before publishing the `shade-pool-circuits-v2` GitHub release.** Never replace files under an existing tag.
- The Helius key is `HELIUS_DEVNET_RPC` in `solana/pool/.env.devnet`. It is the bare key, not a URL. Never echo it, and mask any output that might contain it:
  ```sh
  set -a; . solana/pool/.env.devnet; set +a
  RPC="https://devnet.helius-rpc.com/?api-key=$HELIUS_DEVNET_RPC"
  … | sed -E 's#api-key=[^ &"]*#api-key=***#g; s#Bearer [A-Za-z0-9._-]+#Bearer ***#g'
  ```
  The same file holds `PYTH_API_KEY`, which the suite needs on devnet.
- Always pass `--url "$RPC"` or `-u devnet` to the Solana CLI, because it defaults to mainnet.
- Never print or copy `~/.config/solana/*.json` keypairs. Never deploy `solana/pool/keys/*.json`, the localnet keypair.
- Sohil pastes keys into env files himself: give him the line to add, not a request for the key.
- Commit only when asked. Stop only processes you started. Sohil's dev server on :3000 is his.

## Before you start

- The v2 work is committed on branch `private-defi-solana`, in the commit right after `7017d76`, which is the last v1 commit. Step 1 checks out `7017d76` to run the v1 app.
- Still uncommitted, and not part of this work: the fine-tuning changes (`agent/finetune/*`, `agent/test/finetune.test.ts`, two fine-tuning lines in `ROADMAP.md`), and `solana/pool/Anchor.toml`'s localnet block, which `arcium localnet` generates with paths from this machine.
- Toolchain: README § Toolchain. That's `ARCIUM_NO_UPDATE_CHECK=1`, `/tmp/anchor-bin/anchor` linked to `~/.avm/bin/anchor-1.2.2` (recreate it if `/tmp` was cleared), and Agave 4.4.2 first on `PATH`.

## Where things stand (read 2026-12-25)

| | |
|---|---|
| Program | `FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo`, upgrade authority the deploy wallet. Program data holds 806,320 bytes, 2.0767 SOL of rent |
| MXE | `3mwHosgKHQGi6c8hwhtHrS9ZTvkRT9njvcjzycwzgW1d`, cluster offset 456. **It stays the same:** an in-place upgrade needs no `arcium deploy` |
| Deploy wallet | `4SQPGm4Kk5etc1a953LWTAEjzERKEzscnfGJHcNKDvPQ` (`~/.config/solana/id.json`), **0.3789 SOL** |
| Sohil's Phantom / `REFUND_TO` | `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4`, 6.6587 SOL. It is the v1 app pool's `lp_authority` and owns its only ledger |
| Upgrade buffer keypair | `~/.config/solana/shade_pool-devnet-buffer.json`. Its account is closed, so it can be reused |
| v1 circuits | release `shade-pool-circuits-v1` (prerelease, 4 `.arcis` + `SHA256SUMS`). The repo `s-singh18/shadegpt` is public, so the nodes can fetch from it |
| v2 circuits | `solana/pool/build/*_v2.arcis`, built 2026-12-25 11:12. Each `build/<name>.hash` is the SHA-256 of its `.arcis`, as a byte array, and the program pins those hashes at compile time. `CIRCUIT_BASE_URL` already points at `…/releases/download/shade-pool-circuits-v2` |
| v2 pools | none yet: app `pool_v2` wSOL/USDC would be `7FowPhKmn7G53gtTqVhWbss13brBySTsnSStM9Fg3fa6` |
| Comp defs | the 4 v1 ones exist. The 5 `_v2` ones don't; the suite's `before()` creates them (`tests/shade_pool.ts`, `initCompDef`) |

**v1 accounts on devnet (9 program accounts):**
- **App pool** `ABTgGhcjq6z7jH6HzWHMjt7jBA9WkvS5H1CsHoh6SYB4` (wSOL / Circle USDC `4zMMC9sr…DncDU`):
  - **reserve:** 0.254981 SOL and 14.695039 USDC;
  - **custody:** 0.046019 SOL and 0.304961 USDC;
  - **epoch 1 with 1 unsettled order** (`orders_in_epoch` 1).
- **Its one ledger** `Dfoszc8KSqGmd6bRMoEnX9N6xR9jeBXw2HAshe1tX8qB`: owner `2H89…aB4`, delegate `7UkzM2tYg2h4B8UhNpdWsDjhshoptSzVcxZdwE8vdgbL` (the agent), `swap_epoch` 2. All of the custody above is Sohil's.
- **Suite pools** `3Nu2orqE…` (4 ledgers) and `DNCt4cP2…`: every vault is at 0, so there's nothing to withdraw. Their rent, about 0.03 SOL, can't be recovered, because the program has no close instruction.

**After the upgrade, v1 instructions stop existing.** The v1 pool and ledgers stay on chain, but nothing can move tokens out of the v1 vaults, since only the v1 pool PDA (seed `"pool"`) can sign for them. That's why step 1 comes first.

## Where things stand now (read from devnet 2026-12-29 21:40 UTC)

| | |
|---|---|
| Program | `FgRb…XhLo`, v2 with the curve pools: upgraded in place in slot 538523805 (2026-12-29 21:31 UTC). Program data is 1,102,504 bytes, 2.8394 SOL of rent (0.571 more than the 882,912-byte v2 of 12-25). The oracle pool's layout is unchanged and it still loads; the curve pools are recorded in `ROADMAP.md` and `solana/pool/README.md` |
| Circuits | the `shade-pool-circuits-v2` prerelease, published 2026-12-25 20:32 UTC: 5 `_v2.arcis` and `SHA256SUMS`. The curve pools add `swap_amm_v4` and `provide_amm_v4` from the `shade-pool-circuits-v4` prerelease |
| App pool | `pool_v2` `7FowPhKmn7G53gtTqVhWbss13brBySTsnSStM9Fg3fa6` (wSOL / Circle devnet USDC), LP `2H89…aB4`, fee 20 bps, price age 15 s. Epoch 14, nothing pending; last price $58.86 |
| Reserve | 0.6565 SOL and 21.00 USDC. Shares unchanged: 60.42 in total, 60.12 the protocol LP's, so about 0.30 from private provides |
| Custody | 0.6085 SOL and 17.82 USDC (users' private balances, all ledgers together) |
| Share value | NAV ring (7 points, 12-26 to 12-29): 1.00006 → 0.99999 → 0.99416 → 0.99467 → 0.99399 → 0.98756 → 0.98637; now 0.98713. It fell with SOL (about $60 → $58.9), since the reserve holds SOL |
| Sohil's ledger | `4r72QjzLdG2QSJW8ASx7t5ocw9fSzFjiCvJkZ9KHP9rS`, delegate `7UkzM2tYg2h4B8UhNpdWsDjhshoptSzVcxZdwE8vdgbL`: 50 USDC and 0.25 SOL a trade, 10 a day, `can_provide` off. 1 agent trade so far (12-28), `swap_epoch` 6 |
| Dev wallet's ledger | `7BXhr8tNaf8ADn3Uwg4d6gKQxbQeKjCCsTaKMMUW8dWJ`, owner `APoWfTKQCrvou1dnjSTXt1Fo9wkemiEvLaQXBx6B6Abz` (key only in the test browser profile's localStorage), delegate `FFAQWFcW6EXULd1tcfQorMyG3drmF7zS1gNyyKbpnJBD`: same caps, `can_provide` off. 3 trades on 12-29, `swap_epoch` 14. The wallet holds 4.9068 SOL |
| Agent keys | delegate `7Ukz…dgbL` holds 0.0499 SOL for fees; the dev wallet's delegate `FFAQ…JnBD` holds 0.0300. Keeper `6ud8yYKuoeKZLefsaB3bTZ1d4W4HT2ucgKN3rbno67Mk` holds **0.0200 SOL**: topped up on 2026-12-29 from 0.005934617 with 0.014065383 SOL from the deploy wallet `4SQP…DvPQ` (`2RFKJDutrt9ZWZygKUYpRgvB5Bbz8MuGLFKZ5aDbctbNUTKYn1p2GAdoCEBnuGZMgkAAaf8xH8bfsJXG4nTPVAqe`), which kept 0.178287 SOL. Each settle holds about 0.0019 SOL as a deposit until it finishes; top it up again before long autopilot runs |
| App Pyth poster | `pqWFQWDvTYUJcvgUoRn4SG9YU3Ai17uwJGDJLjYVzij` (`PYTH_POSTER_SECRET` in `app/.env.local`), about 0.0497 SOL |
| Deploy wallet | `4SQPGm4Kk5etc1a953LWTAEjzERKEzscnfGJHcNKDvPQ` (the CLI default key) holds 0.1783 SOL, the upgrade authority. It kept 0.299995 after the 12-29 sweep; Sohil then topped it up for the curve-pools work (the upgrade's 0.571 SOL more rent and the test pool), and the keeper top-up came from it too |
| Failed transactions | only Arcium's duplicate callbacks (`AlreadyCallbackedComputation`, 6204), sent and paid for by the nodes after the first callback lands. That's normal |

### What ran on devnet

| When (UTC) | What | Result |
|---|---|---|
| 12-25 20:26 | program upgrade to v2 | ✅ |
| 12-25 to 12-26 19:22 | the v2 suite, 5 runs. Runs 1–4 had failures that were fixed between runs (among them a `WrongVaaOwner` on a Pyth post); their logs are in that session's scratchpad. Run 5 ended clean | ✅ 13 passing, 2 pending |
| 12-26 20:00–20:03 | Create pool, add 0.5 SOL and 30 USDC to the reserve, start the first epoch, shield 0.3 SOL | ✅ |
| 12-26 20:11–23:21 | 4 private swaps (3 within 90 s at 22:47–22:48, settled 23:12 as a single net), 3 provides, "Move to private" from the vault (0.01 SOL and 15 USDC, one transaction), 4 settles | ✅ |
| 12-26 23:55 to 12-27 02:25 | 3 more provides, one of them back out of the reserve, then a settle | ✅ |
| 12-27 22:39 | unshield after swaps: 5 USDC, then 0.1 SOL arriving unwrapped | ✅ |
| 12-27 22:42 | Agent access: `SetDelegate` | ✅ |
| 12-28 00:09 | agent on Autopilot (`ENGINE=nearai EXECUTION_ENABLED=1 POOL_KEEPER=1`), brief "sell about $1 of SOL for USDC": Pyth post from the delegate key, delegate-signed swap, rent claimed; keeper settled 6 s later (net 0.016789506 SOL / 0.996971 USDC, about 37 bps under Pyth: 20 fee, 1 confidence, about 16 skew). Shares unchanged; custody + reserve stayed exactly 0.741 SOL / 40 USDC. Agent key paid 0.000036 SOL, keeper 0.000020 | ✅ |
| 12-29 05:43–06:23 | guardrail over-limit (§ Still to test 3) on the dev wallet's agent: void, see there | ⚠️ |
| 12-29 | sweep: 1.931606109 SOL from the deploy wallet to `2H89…aB4` (`2X84b3zn…`), 0.299995 kept | ✅ |

The chain can't show whether each order filled or was refused: that bit is encrypted in the ledger's openings. The settle nets are non-zero and match the sizes, so the swaps filled. The agent's swap was sent on Autopilot: no approval was involved.

Two things learned on the agent path:
- **The agent can't read the balance right after Agent access.** `set_delegate` only stores the key; the program re-seals the agent's copy at the ledger's next MPC step (shield, swap or unshield). Until then the agent writes one "can't read your private balance yet" receipt per interval and holds. A tiny shield unblocks it.
- **The mock engine can't follow a brief.** It only buys, from USDC, an asset the account holds none of. Use `ENGINE=nearai` for brief-driven tests.

## Still to test

Each costs only fees unless it says otherwise. Ask before any spend. Mark each done here with the date.

**Agent (the least tested)**
1. **Copilot in the app:** with the strategy on Copilot, a proposal appears and waits. Approve it: one delegate swap, the keeper settles, and the receipt shows `ledger-private`. Reject one: nothing is sent. ✅ 2026-12-29 19:39–19:49 UTC with the dev wallet `APoW…6Abz` and a new Copilot agent (NEAR AI, brief "sell about $0.50 of SOL for USDC"). Grant `57kgN9r5…` (key already at 0.03, so no top-up) and a 0.001 SOL shield `GN2F6SGH…` to re-seal. First proposal (sell ≈0.008516 SOL, guardrails passed) rejected at 19:41: nothing sent from the agent key. The model then held three times ("user has rejected this exact trade") and suggested pausing, so a re-brief was needed for a second proposal. Approved at 19:48:07; "Trade executed" 24 s later: Pyth post `3hyp8cvb…`/`oYm9YoKY…`, delegate swap `5HPV415B…`, rent claim `41fcq9Si…` (agent key net 0.000036 SOL); keeper settled at 19:48:28 (`4ZPBovD7…`, epoch 11 → 12). Private balance 0.0322 SOL / 1.2896 USDC → 0.023696 / 1.7872 (0.008504 SOL for 0.4976 USDC), `trades_today` 2 → 3. `ledger-private` isn't shown anywhere in the UI on the live-deposits path (`Holdings.tsx` only renders the source pill otherwise); the swap itself was the delegate's on this ledger. Found: the agent's PnL reads +$3.18, the whole balance, because its first receipt was the "no access" error at $0 (`AgentMetrics.tsx:35`). Fixed 2026-12-29: PnL counts only valued receipts (now +$0.00). `ledger-private` now shows on the live path too: "Your agents trade from: private balance (shade_pool)" under the wallet holdings.
2. **Simulated:** restart the agent without `EXECUTION_ENABLED`. An approved proposal returns `simulated`, and nothing reaches the chain.
3. **Guardrail over-limit:** set the strategy's per-trade limit under the proposed size. The trade is **rejected, not clamped** (rule 2), with no transaction. ⚠️ 2026-12-29, void on devnet. The lowest Max single trade is $10 (the dev wallet's account showed a $5 ceiling), so the test brief asked for $15. NEAR AI sees the levers in its prompt and held three times instead of proposing over the cap ("max_trade_usd is $5 and the user said not to reduce"), so the code guardrail never ran. No transaction was sent. The code path is covered by `packages/shared/test/guardrails.test.ts` ("rejects rather than clamps") and `agent/test/loop.test.ts` ("the $500 hard cap blocks a bigger LLM proposal"). An on-chain run needs a forced over-cap proposal.
4. **On-chain cap:** set the ledger cap (Agent access) under the guardrail limit, for example 1 USDC. `ConfidentialSwapExecutor` refuses before sending, so no fee is spent. A raw send would be refused by the program. ✅ 2026-12-29 19:58–20:09 UTC with the dev wallet: Update caps set 0.001 SOL a trade (`JzVLMw6R…`, `max_in_base` 1000000; it also topped the agent key up by 0.000036). A new Copilot agent (the first one was inside its 240-min gap) proposed selling ≈0.0085 SOL. Its first two proposals were blocked by the code guardrail first (price impact 51.1 bps over the conservative 50 bps ceiling, no transaction), so the agent was moved to balanced with 100 bps. The third, approved at 20:06:56, failed in the enclave with "Over the per-trade cap you set on your private balance." and the toast "Trade didn't execute". No transaction from the agent key (still exactly 0.03 SOL), `trades_today` unchanged. Cap restored to 0.25 SOL (`3G2YLtqy…`). Found: the approval card says "Guardrails: all passed" without checking the ledger cap; the model called the refusal "transient" and re-proposed the same trade at once (rejected, agent paused); and after a reload the Agent access cap fields show the defaults, not the live caps, so "Update caps" can silently reset custom caps. Fixed 2026-12-29: the card checks the on-chain caps (`ledgerCaps.ts`) and disables Approve with "Over the per-trade cap on your private balance (0.001 SOL)…"; the executor's refusals carry a code (`onchain_cap`, `onchain_daily_limit`, `no_agent_access`, `private_balance_short`) that reaches the model's recent_outcomes, and the prompt says these aren't transient; the cap fields fill from the chain and follow it. Seen live 2026-12-29 21:21–21:29 UTC (0.00001 SOL): Update caps to 0.001 SOL (`BvxMqVzS…`); after a full reload the field read 0.001, not the 0.25 default. The restarted cap test agent proposed selling ≈0.008465 SOL; the card showed "On-chain caps: over" and the over-cap message, with Approve & sign disabled. Rejected, agent paused, cap restored to 0.25 SOL (`5w9cXmBd…`). Before the restart, the agent held on its own, citing the earlier rejection of the same trade. Also seen: the strategy sidebar's guardrail preview reads "SOL would be 6320.4% of the portfolio, over its 25% limit", which is wrong: the preview's default $200 buy is more than the $3.18 balance, and the allocation check counted the missing money. Fixed in the preview (`GuardrailPreview.tsx` hides allocation and reserve-floor lines when the trade is already refused for the balance). `guardrails.ts` is unchanged, because the fine-tune trace generator relies on its exact violation list.
5. **Autopilot:** switch the lever. The agent sends without approval, still inside both limits, and `tradesToday` goes up. ✅ 2026-12-28 00:09 (the swap above).
6. **Revoke:** Agent access → Revoke. The agent's next swap is refused (`delegate` null), and the app shows the agent has no access. Program side ✅ 2026-12-29 on localnet: the suite's revoke test checks that only the owner can revoke, that a revoke clears the key, caps and permissions, that the revoked agent's swap, provide and self re-grant are refused, and that the owner's next MPC step seals the agent copy to the owner's key. App side ✅ 2026-12-29 19:30 UTC with the dev wallet `APoW…6Abz` (ledger `7BXh…dWJ`): "Let agents trade privately" flipped the panel off → "✓ agent can trade" and set the ledger delegate to `FFAQ…nJBD` with 50 USDC / 0.25 SOL / 10 a day, topping the agent key from 0.027597 to exactly 0.03 SOL (0.002408 SOL with the fee). A 0.001 SOL shield re-sealed the agent's copy (`agent_opening_nonce` changed). Revoke (`2btJUPhA…qjb6E`) flipped the panel back to "off" and cleared the delegate to `1111…1111` with all caps 0. Not run: the refused agent swap after revoke (the agent wasn't on Autopilot for this wallet); the localnet suite covers it.
7. **`can_provide` stays off:** the agent reports its reserve position but never provides (v2 follow-up: agent LP needs its own guardrails first).

**Refusals in the app**
8. **Over-balance:** swap, provide and unshield above the private balance are refused before the wallet opens. ✅ 2026-12-29 20:16 UTC, dev wallet with 1.7872 private USDC: swap 2 USDC → "Not enough USDC" (disabled); unshield 2 → "Not enough shielded USDC" (disabled); `/pool/sol-usdc` Add 2 → "More than your private balance holds.", Add to pool disabled.
9. **Dust swap** (0.000001 USDC): the circuit refuses it, and the card reports "refused" from the opening. ⚠️ 2026-12-29: the example is wrong way round. 0.000001 USDC buys 17 lamports, which the circuit counts as filled (`filled = out > 0`); it went through as "Swapped privately" (`4q4QRm3h…`, 0.000016 SOL) with no refused note, which is correct. True dust (sell 0.000000001 SOL, output under 1 micro-USDC) is now blocked before signing: "The pool would refuse this order: its output rounds to zero, or the pool's liquidity can't pay it.", Swap disabled. So the card's "The pool's circuit refused your last request" note can't be reached from the UI; the localnet suite covers the circuit side.
10. **Posting off:** comment out `PYTH_POSTER_SECRET`, restart the app, swap. Expect `/api/pyth/post` 503, then a clean `StalePrice` with a readable error and nothing queued. Restore the key.
11. **Post skipped:** two swaps within 5 s. The second `/api/pyth/post` returns `posted: false` (DevTools → Network). ⚠️ 2026-12-29 20:38 UTC, not reachable by one user: two 0.01 USDC swaps sent back to back (`2GTDuvzX…`, `L9mLq3qw…`) took 7.8 s and 7.5 s from click to "Swapped privately", and the second can't start before the first's MPC callback, so the posts were 8 s apart and both posted (poster `pqWF…` sent two pairs; server log "posted a price (2 in the last minute)"). The 5 s skip (`FRESH_SECS`) only applies across users or with the agent; test it with two browsers.
12. **Slow approval:** wait about 30 s in Phantom before approving. It still lands, because the price is posted after signing.
13. **Unshield before settle:** right after a swap, unshield is disabled with the "waiting for epoch N" note. ✅ 2026-12-29 20:17 UTC (current wording): right after the swap the Unshield button reads "Epoch settling…" (disabled), and with an amount typed the note says "Your last swap has to settle first, about a minute." Both cleared after the keeper's settle.

**Two wallets** (about 0.003 SOL of ledger rent, plus devnet USDC from Circle's faucet)
14. A second Phantom account shields and swaps **in the same epoch** as `2H89…`. One settle, one net for both.
15. That wallet sees the non-LP view: no Pool admin, and only its own position.

**Pool pages and display**
16. `/pool`: price, reserve, shielded total, share value and 7d APR match the table above; volume says "hidden"; your position appears after unlock.
    - ✅ 2026-12-29 20:47 UTC, against chain state read at the same time (the table above is from 12-28): price $58.8616 = pool.price; liquidity $60 = reserve 0.656514 SOL + 21.0025 USDC ($59.65); private balances $54 = custody 0.608486 SOL + 17.8165 USDC ($53.63); share value 0.9871 = 0.987128; volume "hidden". APR (7d) shows "—" by design (`stats.ts` needs 7 days of NAV history; the ring spans 3.0 days, and the detail page says "needs 7 days · -1.37% over 3.0 days"). Your position: "locked", then after Unlock (a message signature, no transaction) "$3.18 private · $0.00 in pool". The unlock survived a full page load, so the saved ledger key (item 18) is working. Also new on the page: a Curve pools section (another session's AMM work, "No curve pools yet").
17. `/pool/sol-usdc`: the share-value chart shows the ring's 4 points; the Provide and Withdraw tabs, including the typed-percentage withdraw; Pool admin collapsed.
    - ✅ 2026-12-29 20:48. The ring now holds **7** points (12-26 to 12-29), and the line draws all 7, spaced by time. The SOL price toggle switches to "Pyth SOL/USD, sampled since you opened this page". Details, Add and Withdraw tabs (Provide is now "Add"): Add 1 USDC previews 1.013 shares (= 1 / 0.987128) and private USDC 1.7672 → 0.76715. Max fills the exact 1.76715, and the 1.7672 label rounds half up. Withdraw with 0 shares: disabled, "You have nothing in the pool yet." Typed percentage: letters, a minus sign and a third decimal place are ignored as you type, and 150 shows "Enter a share from 0.01% to 100%." Pool admin is now an Admin bottom tab that only the LP wallet sees (`showAdmin = isLp || …` in `PoolDetail.tsx`), so the dev wallet doesn't see it. Check its collapsed state with Sohil's wallet. Nothing sent.
18. Reload: no unlock prompt, and balances and shares come back verified against the commitment. Disconnect, connect again: the wallet asks for the unlock signature again.
19. A narrow window (phone width) on `/swap`, `/pool` and `/pool/sol-usdc`.
    - ✅ 2026-12-29 20:49, at 390×844: no page-level sideways scroll on any of the three. `/swap` and `/pool/sol-usdc` lay out cleanly; the detail positions table scrolls inside its box. ⚠️ Cosmetic: on `/pool` the last column, "Your position", is squeezed to 70 px, so "$3.18 private · $0.00 in pool" wraps into four lines and is half cut off until you scroll the table about 48 px (a `whitespace-nowrap` on that cell would fix it).
    - Fixed 2026-12-29 21:00 in `PoolsTable.tsx` (`db27016`). Below `lg` the position cell shows two lines, "$3.18 private" over "$0.00 in pool", each kept on one line. Below `sm` the fee pill sits under the pair name, the table uses `text-xs`, and the card padding is `p-4`. At 390 px the table is 324 px wide in a 324 px content box, so nothing scrolls; desktop is unchanged.

**Later, not needed for M4**
20. LP exit and exit-mode redemption on the app pool. Only on a throwaway pool: exit freezes the pool.

## Curve pools: still to test

Playwright checks for the curve pools (on devnet since 2026-12-29; see `solana/pool/README.md`), to run once their app pages are finished. Test pool: SOL/USDC at 0.3%, `6gKWfsNpkgE6XcszCL512J3qy1jYxDrU1p9tADLZwMXM`. The same rules apply as above: ask before any spend and state its cost, and mark each done here with the date. Check numbers against a read of the chain, and quotes against `packages/shared/src/amm.ts`.

**Read-only (no transactions)**
- C1. **List:** `/pool` shows the test pool under Curve pools, and its fee tier, reserves and price match the chain.
    - ✅ 2026-12-29 22:00 UTC, dev wallet `APoW…6Abz`: SOL / USDC 0.3%, price 58.98, reserves 0.05 SOL · 2.949 USDC, live; all equal to the chain (reserve vaults 50,000,000 lamports / 2,949,000, `config.maxFlowBps` 1000, `lockUntil` 12-30 21:37 UTC).
- C2. **Pool page:** `/pool/amm/<address>` shows reserves, spot price, epoch and the creator lock. A `PreviewNote` shows wherever data is still sample (rule 4).
    - ✅ 2026-12-29 22:00, except the lock: price, reserves, value 5.898 USDC, fee, status "live #0", explorer link and the epoch card are right, and the `PreviewNote` shows. ⚠️ The creator lock (until 12-30 21:37 UTC) is shown nowhere on the page, at least to a wallet that isn't the creator.
    - Fixed 2026-12-30: a "Creator lock" row in the Pool card shows when the creator's liquidity frees up ("…stays until 12/30/2026, 1:37:20 PM" for the test pool), or that it has passed.
- C3. **Quote:** the output for a typed amount equals `amm.ts` on the epoch-start reserves. It is never above exact x·y=k, and price impact grows with size.
    - ✅ 2026-12-29 22:01: eight amounts matched `quoteSwap` to the unit. Buy 0.1 USDC → 0.001633 SOL (1,633,248 lamports; exact curve 1,635,123); buy 0.2949 → 0.004488; sell 0.001 SOL → 0.05763 USDC; sell 0.005 → 0.264701; sell 100 lamports → 0.000004.
- C4. **Flow cap in the quote:** an amount over the per-epoch cap (10% by default) is refused in the UI before anything is sent. One just under it is allowed.
    - ✅ 2026-12-29 22:01: buy 0.2949 USDC (exactly 10% of 2.949) quotes, 0.294901 shows "Over this epoch's flow cap: try a smaller order." Sell 0.005 SOL quotes, 0.005000001 is refused. The button stays disabled.
- C5. **Slippage:** 0.5%, 1% (default) and 3% each change the shown minimum to `minOutFor(out, bps)`.
    - ✅ 2026-12-29 22:02, sell 0.005 SOL: minimum 0.263377 at 0.5%, 0.262053 at 1%, 0.256759 at 3%, each `floor(264701 × (1 − bps))`.
- C6. **Input parsing:** "0", ".", too many decimals, a negative number, a pasted "1,000" and a huge number each disable the button or show a clear note. Tiny amounts show without scientific notation (`fmtUnits`).
    - ✅ mostly, 2026-12-29 22:02: "0", ".", "-1", "1e-3", "abc" and 10 decimals on SOL show "—" and "Enter an amount" (no note saying why). A huge number shows the flow-cap note; spaces around a number are accepted. ⚠️ A pasted "1,000" becomes "1.000": the comma is read as a decimal point, so a thousand turns into one.
    - Fixed 2026-12-30: `parseUnits` (`app/lib/client/curveTrade.ts`, now shared by the create form) reads commas as the app prints numbers. "1,000" and "1,234.5" are thousands groups; a lone comma with no dot is a decimal comma ("0,001" is 0.001, since a group never starts with 0). The text is parsed as typed rather than rewritten on each keystroke, so typing "1,000" passes through "1," safely. Checked in the browser: "0,001" SOL quotes 0.05763 USDC, "1,000" hits the flow cap.
- C7. **SOL fee reserve:** Max on native SOL leaves 0.02 SOL for fees (`shieldable`). Max on USDC takes all of it.
    - ✅ 2026-12-29 22:03, with no Max button on the curve page (the only Max is the oracle pool's, in the account drawer): with 4.906750007 SOL in the wallet, shielding 4.88675 is allowed and 4.886751 shows "Not enough SOL", so exactly 0.02 SOL stays. USDC (0 in the wallet) shows "Not enough USDC". Nothing was sent.
- C8. **Bad addresses:** `/pool/amm/` with a random key, the oracle pool's address, or a replaced pool shows a "not a curve pool" or "replaced" state, not a crash.
    - ⚠️ 2026-12-29 22:03. "notanaddress" shows "Couldn't read the pool: Expected base58-encoded address string…" (the library's message). The System Program's address shows "not a shade_pool Pool account". **The oracle pool's address and an unused address both stay on "Reading the pool…" forever:** `readCurvePool` returns `null` for "no account" and "not a curve pool", and `CurvePoolDetail.tsx:38` reads `null` as still loading.
    - Fixed 2026-12-30: the page reads the pool with `loadCurvePool`, which throws a reason, and shows it in a "No curve pool here" card with a link back. The oracle pool's address says "This is an oracle-priced pool, not a curve pool. Open it from the pools list."; an unused address says "Nothing is at this address on this cluster."; a malformed one "That isn't a Solana address." Both cases that used to spin now answer within a second.
- C9. **Phone width** (390×844): the Curve pools list and the pool page have no page-level sideways scroll and no clipped columns (as #19 found on the oracle table).
    - ⚠️ 2026-12-29 22:05. The pool page is clean at 390 px (no sideways scroll; screenshot `.playwright-mcp/curve-390.png`). The Curve pools table on `/pool` is 8 px too wide for its card (`p-5`, table 324 px plus the fee pill): "Status" runs into the padding, the card scrolls sideways, and Reserves wraps to four lines. The same fix as the oracle table in `db27016` (`p-4 sm:p-5`, `text-xs`, stacked fee pill) would do.
    - Fixed 2026-12-30 with the `db27016` treatment: `p-4 sm:p-5`, `text-xs sm:text-sm`, the fee pill under the pair below `sm`, and the reserves one side per line below `lg`. At 390 px both tables now fit their cards exactly (356 of 356 px), with no sideways scroll (`.playwright-mcp/curve-list-390-fixed.png`).

**Create (`/pool/create`)**
- C10. **Form checks**, read-only: a same-mint pair, an unknown mint, an empty side and a fee tier other than 5, 30 or 100 bps are refused. The price preview follows the deposit ratio. For SOL/USDC at 30 bps it finds the existing test pool, so the next index or replacement shows correctly (`nextPoolIndex`).
    - ✅ with findings, 2026-12-29 22:06–22:09. Same mint and a malformed address: "Enter two different mint addresses." An unused key or a wallet address as a mint: "One of those addresses isn't a token mint on this cluster." An empty or 0 side: "Enter both amounts." Fee tiers are buttons, so only 5, 30 and 100 bps can be chosen. SOL/USDC at 0.3% (preset or typed as custom mints) finds `6gKW…` and blocks with "A pool at this fee already runs for this pair"; 0.05% and 1% show NEW (the chain has no slot for either). Opening price is quote ÷ base (0.6 / 0.01 → 60), shares minted 2 × the quote amount, 1,000 locked. ⚠️ **No wallet balance check:** with 0 USDC and 4.9068 SOL, Create pool is enabled for 0.6 USDC and for 5 SOL (not clicked). ⚠️ **The reversed pair is a new pool:** USDC/SOL at 0.3% shows NEW, so a second SOL/USDC market at the same fee can be opened by swapping base and quote; its preview shows "Opening price 60" with no units (60 SOL per USDC). ⚠️ No warning when the opening price is far from the market (0.12 or 6,000,000 USDC per SOL are accepted). Once, after a reload while the other session was editing this file, 0.05% kept the 0.3% "already runs" note for about 8 s; not reproduced in five more switches.
    - Fixed 2026-12-30. **Balance check:** the form reads the wallet's balance of each side and refuses with "Not enough USDC in your wallet." (seen with the dev wallet, which has none), or "Not enough SOL: this needs about … SOL with rent and fees." when native SOL can't cover a SOL side plus 0.02 rent plus the 0.02 fee reserve (`createShortfall`, unit-tested; not reachable live with this wallet). **Reversed pair:** `nextPoolIndex` also reads the (quote, base, fee) slot and refuses with "A pool at this fee already runs for these two tokens the other way round (6gKW…)." This is the app's check only: the program still keys slots by (base, quote, fee), so a direct transaction could open the reversed market. **Units:** the opening price reads "60 USDC per SOL" ("50 SOL per USDC" for the reversed pair). **Market warning** (added after): for SOL and USDC either way round, a Market row shows Pyth SOL/USD (taken from the oracle pool's reading; ignored when over an hour old) with the gap, and a note under the button warns at 5% or more, without blocking: 300 USDC per SOL showed "405.2% above the market (300 vs 59.3879 USDC per SOL, Pyth). Traders will sell SOL to the pool…", 30 showed "49.5% below", 60 showed "+1%" and no note, and USDC/SOL at 0.05% compared against 1/price (`openingPriceGap`, unit-tested). Other pairs have no market price and get no warning.
- C11. **Create a small pool** on a fee tier the test pool doesn't use (transaction, plus rent for the new accounts: measure first). It appears in the list with 1,000 shares locked for good and the creator lock shown.
    - ✅ with findings, 2026-12-30 04:56: from the dev wallet in the app (0.02 USDC unshielded from `6gKW…` first). SOL/USDC at 0.05%, 0.0003 SOL + 0.0178 USDC, 1-day lock: the preview read opening price 59.3333 USDC per SOL, market 59.0266 (+0.5%, no warning), 35,600 shares, 1,000 locked, 34,600 yours, pool "new". It created `2iHiM9XvHHkE1eXEUBJ3zFj7s5Wmh5tFNBqDvjniD9x1` and opened its page, where the first epoch had already settled. On chain everything matches the preview: price 59333333, `total_shares` 35,600, `protocol_shares` 34,600, flow seeded, slot (SOL, USDC, 5) at index 0, and `lock_until` exactly 24 h after creation. The list shows it as live with its price and reserves. ⚠️ **Cost:** 0.00784 SOL in all, including the 0.0003 SOL deposit (pool account rent is 0.00342). The form says "about 0.02 SOL of rent", which overstates the cost about 3×. ⚠️ The pools list doesn't show the 1,000 locked shares or the creator lock; only the pool page does. ⚠️ **Two "Your shares" rows:** on the new pool's page, the Liquidity card reads "Your shares 0 (0.00%)" (private LP shares) and the "Your liquidity" card reads "Your shares 34600" (creator shares). They should be told apart. This pool now holds the 0.05% slot, so the next SOL/USDC pool at 0.05% is a replacement (C12).
    - Fixed 2026-12-30. **Rent:** the create transaction opened 7 accounts for 7,632,300 lamports: the pool (1,202 bytes), its config (91 bytes), the slot (115 bytes) and four token accounts (165 bytes each), at devnet's rate of (bytes + 128) × 2,575. The form now asks the chain for the rent of each size (`readCreateRent`, once per tab) and reads "Creating costs about 0.007632 SOL of rent". A replacement doesn't count the slot, which already exists. The wallet check uses the same figure instead of a fixed 0.02 SOL (`createRentLamports`, unit-tested against these numbers). **List:** each curve pool's Status cell shows "locked to <date>" while its creator lock holds (the full time is in the tooltip), and the note under the table says each pool keeps 1,000 shares locked for good. At 390 px the table is 324 px wide in its 356 px card. **Labels:** the Liquidity card reads "Your private shares"; the creator's card is "Your creator liquidity", with "Creator shares".
- C12. **Replacement** (transaction): creating on the same pair and fee as a pool in exit mode or emptied gives a new index. The old pool stays reachable and is marked replaced.
    - ⏭️ Skipped 2026-12-30: it needs the slot's pool in exit mode or emptied. Exit mode only follows a request that waits a full stall period (216,000 slots, about a day) with no callback; emptying needs the creator lock (at least a day in the app) to end first. The earliest is to empty `2iHi…D9x1` after 2026-12-31 04:56 UTC and then create #1 at 0.05%. The localnet suite (`tests/shade_pool_amm.ts`) covers it.

**Trading (needs shield, swap and LP on curve pools in the app)**
- C13. **Smoke test:** shield into the curve pool's ledger, then swap SOL → USDC. The swap stays pending until the keeper settles. The spot price moves only at settle, by the net flow. The private balance changes by the quoted amount.
    - ✅ 2026-12-30 04:34 UTC, dev wallet `APoW…6Abz` on `6gKW…`: shielded 0.02 SOL (first shield opens the curve ledger, about 0.0023 SOL rent), then sold 0.002 SOL at 1%. Quote 0.112915 USDC, exactly `quoteSwap`; the private balance moved by exactly that; the price stayed 58.98 with "1 order is already in this epoch" until the settle, which moved reserves by the net only: 0.05 → 0.052 SOL, 2.949 → 2.836085 USDC (price 54.5401).
- C14. **Two swaps in one epoch**, one each way: both fill against the same epoch-start reserves, and the price at settle reflects only the net flow.
    - ✅ 2026-12-30 04:35–04:36, epoch 1: sold 0.0004 SOL (0.021583 USDC, the quote) and bought SOL with 0.05 USDC (0.000898 SOL, the quote), both priced off the epoch-start reserves; a third, refused order (C16) sat between them. The settle moved reserves by exactly the net: 0.052 − 0.000498 = 0.051502 SOL, 2.836085 + 0.028417 = 2.864502 USDC (price 55.6192).
- C15. **min_out refusal:** at 0.5% slippage, move the price first from a second wallet or tab. The circuit refuses, nothing moves, and the UI says why rather than giving a generic error.
    - ✅ with findings, 2026-12-30 04:35: done from the same wallet, since the app quotes every order as the epoch's first (`prevIn: 0n`): after the 0.002 SOL sell, a second 0.002 SOL sell at 0.5% (quote 0.112915, minimum 0.11235; the real fill is about 8% lower) was refused by the circuit and nothing moved (0.018 SOL · 0.112915 USDC before and after). ⚠️ The toast still says "Done: Swap sealed and filled". ⚠️ The note under the button lists every possible reason ("below your minimum fill, over this epoch's flow cap, past the pool's price range, or more than your balance"), not the one that applied: the circuit returns a refusal without its reason.
    - ✅ Fixed and rechecked 2026-12-30 04:50, epoch 3: sold 0.0004 SOL (filled at the quote, 0.022009 USDC, "Swap sealed and filled"), then 0.0004 SOL at 0.5% (minimum 0.021898). Refused, nothing moved. A warn toast reads "Swap refused: nothing moved", and the swap card's note names the reason, which the app works out from the order it sent: "earlier orders on your side this epoch pushed the fill below your minimum … Allow more slippage, or wait for the next epoch." This run found two more bugs, both fixed in the same change: the toast body was still the generic list, and the note was repeated in the Liquidity card. Each note now shows only in the card that sent the request. After a reload the tab no longer knows what it sent, so the swap card falls back to a one-line generic note.
- C16. **Flow-cap refusal on chain:** an over-cap amount that gets past the UI (set the input directly) is refused by the circuit.
    - ✅ 2026-12-30 04:35, epoch 1 (cap 10% of 0.052 = 0.0052 SOL): sold 0.0004 SOL, then 0.005 SOL at 3%. The UI passes 0.005 (under the cap alone); together they are 0.0054, and the slippage on the second is about 1.5%, so the cap is the only reason left. Refused, nothing moved. Same toast as C15.
- C17. **Unshield before settle** is blocked with the "settle first" note, as #13 is on the oracle pool.
    - ✅ 2026-12-30 04:36: with three orders in epoch 1, Unshield is disabled and reads "Epoch settling…"; it came back as soon as the epoch settled.
- C18. **Keeper:** with `POOL_KEEPER_CURVE_POOLS` set, the dev agent's keeper settles the curve pool, and the pool page's epoch moves on without a reload.
    - ✅ 2026-12-30 04:35–04:37: epochs 0, 1 and 2 were each settled within about a minute of falling due, with no "Settle now" click, and the page moved to the next epoch with no reload. All three `SettleEpoch` transactions (04:35:13, 04:36:19, 04:37:23 UTC) were signed by the keeper `6ud8…`, so the dev agent already settles curve pools with `POOL_KEEPER_CURVE_POOLS` at its default (5).

**Liquidity**
- C19. **Two-sided add:** the second side fills itself in at the reserve ratio, the shares received match `provide_amm`, and a lopsided entry is refused or corrected.
    - ✅ with a finding, 2026-12-30 04:36: 0.05 USDC filled the SOL side at the reserve ratio (0.000898971); the preview's 102,949 shares = 50,000 / 2,864,502 × 5,898,000, and that is what landed, using exactly 0.000899 SOL + 0.05 USDC. Typing 0.005 SOL instead refills USDC at the ratio (0.278096), so a lopsided entry can't be sent. ⚠️ With that more than the shielded USDC, the button reads "Shield both tokens first" although both are shielded; "Not enough shielded USDC" would say why. Minor: the share line shows 1.75% before the settle against the preview's 1.72% "after it lands". The settle of epoch 2 moved reserves by the add and remove net (0.051952 SOL · 2.889503 USDC) and left the price at 55.6192.
- C20. **Remove:** each side is paid out pro rata. The creator can't remove inside the creator lock.
    - ✅ for pro rata, 2026-12-30 04:37: 50% (51,474 shares) previewed and paid 0.000449 SOL + 0.024999 USDC into the shielded balance, each 51,474 / 5,898,000 of the reserve; 51,475 shares left. Not run: the creator-lock refusal, which needs the creator's wallet (the deploy wallet `4SQP…`); the lock ends 12-30 21:37 UTC.
- C21. **Exit mode** (throwaway pool only): the creator lock still holds, swaps are refused, and LPs can still remove.
    - ⏭️ Skipped 2026-12-30, for the same reason as C12: no devnet pool can enter exit mode within a day without a one-off script that sets a short stall. The localnet suite covers it.

**Across pools and the agent**
- C22. **Pools stay apart:** after curve pool trades, the oracle pool's private balance, the ledger caps and the agent approval card are unchanged.
    - ✅ 2026-12-30 04:38: the dev wallet's oracle ledger `7BXh…dWJ` last changed 2026-12-29 21:29 UTC and the oracle pool 20:39, both before these runs; the oracle pool page still shows its own private balance (0.024036 SOL · 1.7672 USDC, epoch 14). Not looked at: the agent approval card (no agent action ran).
- C23. **Two-pool hooks:** switching between the two pools never shows one pool's balances, epoch or pending swap on the other (the app's single-pool hooks are getting a pool parameter, so this is where it could break).
    - ✅ 2026-12-30 04:38: curve → oracle → curve through the app's links (client-side): the oracle page showed only its figures, and the curve page showed its own (0.018048 SOL · 0.059497 USDC, 51,475 shares, epoch 3) from the first frame, sampled 8 times over 6 s.
- C24. **Agent on a curve pool**, if planned: an over-cap or min_out refusal comes back with its own reason code in `recent_outcomes`, like the oracle pool refusals.
    - n/a 2026-12-30: the agent doesn't trade curve pools; its only curve pool code is the keeper's settle (`agent/src/adapters/shadePool.ts`). Run this once agent trading on curve pools is planned.
- C25. **Quiet-epoch privacy warning** (9d5eac0): before you send, the swap and liquidity cards (curve pools, and the oracle pool's swap card and add/withdraw panel) warn when no one else has ordered in the epoch yet. A lone order's size and direction show in the net that settles. Your own orders aren't counted: the ledger's `swapEpoch` = epoch + 1 shows at least one, and the tab counts the rest (`app/lib/client/quietEpoch.ts`). Shields don't count; the pool's `ordersInEpoch` counts only sealed swaps and liquidity orders. Check that (a) it shows only once an order is ready to send; (b) after your own order lands, it still shows for a second one in the same epoch; (c) it goes away once someone else's order is in (the Epoch card's "Orders this epoch" is above yours); (d) a reload keeps (b) right.
    - ✅ (a), read-only, 2026-12-30 06:21 UTC, dev wallet, Playwright: on `6gKW…`, the swap card showed the swap version above "Swap privately" for a 0.01 USDC buy, not while empty. The liquidity card showed the liquidity version for a 0.01 USDC add (the form filled in 0.00018257 SOL, ≈ 20,747 shares). On `/swap` it showed under "Swap privately" for a 0.01 USDC sell. Nothing was sent. Not yet checked: the oracle pool's add/withdraw panel, and (b)–(d), which need real orders (about 0.00001 SOL each). Expect it on nearly every devnet order, since devnet is quiet.

**Ranged pool (Phase B, price range)**

The program on devnet has supported a pool-wide price range since 2026-12-29 (slot 538607464, the 1,117,560-byte build in `solana/pool/target/devnet-v5`). Ranged test pool: SOL/USDC at 1%, range 50–70 USDC per SOL, `Dx6TwiT5fH9d48j36pNipkSp6FPfbzKQfJs5i4Z8dumx`. It was created from the deploy wallet with 0.05 SOL + 3 USDC. Opening price 59.228063, 5,961,403 shares (1,000 locked), first settle in 3.0 s; the creator lock lasts until 2026-12-31 03:32 UTC. Swaps price from its virtual reserves, 0.623792887 SOL · 36.946045 USDC, so the flow cap is 10% of those (3.694604 USDC, 0.062379288 SOL), not of the real reserves. A swap that would take more than the real reserve on the out side, that is past a bound, is refused. **The localnet ranged-pool test (`tests/shade_pool_amm.ts`) hasn't run yet**, so R4–R7 are the first time a range-priced fill or a refusal at a bound goes through the MPC. The amounts below come from `amm.ts` and hold only for the epoch's first order on each side. After a fill, quote again.

- R1. **Pool page**, read-only: the Pool card shows Range "50 – 70 USDC", price 59.2281, reserves 0.05 SOL · 3 USDC, fee 1%, status "live #0", and the creator lock.
    - ✅ 2026-12-29 (03:33 UTC 12-30), no wallet: all as listed, value 5.9614 USDC, the `PreviewNote` showing, no console errors. Chain read: `price` 59228063, `curvePoolRange` 50000000/70000000, index 0.
- R2. **Quote**, read-only: buy 0.5 USDC → 0.00824555 SOL; sell 0.005 SOL → 0.290851 USDC. The range is what makes these fill well: buy 0.3 USDC quotes 0.004974195 SOL here, while a full-range pool with the same 0.05 SOL + 3 USDC would pay 0.00445995. On that pool 0.3 USDC would already be its whole flow cap, and 0.5 USDC would be refused.
    - ✅ 2026-12-29 (04:40 UTC 12-30), no wallet, pool unchanged since R1 (chain read first). Buy 0.5 USDC → "≈ 0.008246 SOL", at least 0.008163 at 1% (`floor(8,245,550 × 0.99)`). Buy 0.3 → 0.004974 SOL, at least 0.004924. Sell 0.005 SOL → 0.290851 USDC, at least 0.287942. The card shows 6 decimals, so SOL amounts are checked to the 6th decimal, not to the lamport.
- R3. **Refused past the range in the UI**, read-only: buy 3.279512 USDC quotes 0.049999996 SOL; 3.279513 shows "More than the pool holds: this would take the price past its range…" with the button disabled and no minimum shown. Sell 0.056170751 SOL quotes 3 USDC (all of the real quote); 0.056170752 is refused the same way. Both edges are under the flow cap, so the range note, not the cap note, must show. Over 3.694604 USDC or 0.062379288 SOL, the cap note shows instead.
    - ✅ 2026-12-29 (04:40 UTC 12-30), all four edges exact to the unit. Buy 3.279512 USDC → "≈ 0.05 SOL", at least 0.0495; 3.279513 → "More than the pool holds: this would take the price past its range. Try a smaller order.", no minimum shown. The range note holds through 3.694604; 3.694605 → "Over this epoch's flow cap: try a smaller order." Sell 0.056170751 SOL → "≈ 3 USDC", at least 2.97; 0.056170752 → the range note, which holds through 0.062379288; 0.062379289 → the cap note. No console errors or warnings. Not checked: with no wallet connected the button reads "Connect wallet to swap" and is always disabled, so that a refusal disables it is left for R4 with Phantom. Note: the UI allows a sell that takes all 3 USDC of the real quote (out = reserve), so the circuit's solvency check must allow equality too. R7 should check that.
- R4. **Smoke test** (Phantom; shield a few USDC and about 0.01 SOL, plus fees): buy 0.5 USDC. The private balance changes by the quote, the order stays pending until the keeper settles, and then the price rises from 59.2281 and stays at or below 70. After settle, the reserves read [0.05 SOL − out, 3.495 USDC] (the fee stays in the reserve), and the price equals `curveSpotPrice` on them.
    - ✅ 2026-12-30 05:13–05:15, from the dev wallet (not Phantom), sell-first because it had SOL and almost no USDC. Before: reserves 0.051 SOL · 3.06 USDC (Phantom `2H89…` had added liquidity at 04:52), price 59.228063. Shielded 0.07 SOL (first shield, ledger opened). Sold 0.005 SOL: the UI quoted 0.290897 USDC (at least 0.287988), the same as `quoteSwap` on a chain read, and the private balance moved by exactly that. The order showed as pending ("Epoch settling…", shares "updates at settle") until the keeper settled epoch 1 within about a minute. After the settle the reserves were 56,000,000 lamports · 2,769,103 (the whole 0.005 SOL went in, so the fee stays in the reserve), and the price was 58.313009, equal to `curveSpotPrice` on them and above 50.
    - ✅ 2026-12-30 05:37 UTC, Playwright with the dev wallet `APoW…6Abz`, after other sessions' and Sohil's trades had moved the pool to 51.437386 (reserves 0.099637025 SOL · 0.505071 USDC, epoch 8). Shielded 1 USDC, then bought with 0.5: the card quoted ≈ 0.009491 SOL (spec 9,490,625 lamports), "Swap sealed and filled", shielded USDC 1 → 0.5. The keeper settled within seconds: price 52,877,827 and reserves [90,146,400 lamports, 1,005,071] on chain, both equal to `amm.ts`; custody grew by exactly 9,490,625. (Sohil's two attempts earlier were a liquidity add on this pool and a swap on the oracle pool, so they aren't R4.)
- R5. **Sell back** in a later epoch: a small sell fills, the price falls, and it stays at or above 50.
    - ✅ 2026-12-30 05:14–05:15, epoch 2: bought with all 0.290897 USDC; the UI and `quoteSwap` agreed on 0.004900638 SOL, and it filled exactly. After the settle the reserves were 51,099,362 lamports · 3,060,000 and the price was 59.218764, below 70. The round trip left the LPs about 0.0001 SOL of fees.
    - ✅ 2026-12-30 05:38, epoch 9: sold 0.005 SOL, quoted 0.259864 USDC = spec; filled, shielded USDC +0.259864. Settle: price 52,125,051, reserves [95,146,400, 745,207], equal to the spec; above 50.
- R6. **Refusal at a bound on chain**: an order just past the R3 edge that gets past the UI (set the input directly, or hand-build the order) is refused by the circuit's solvency check. Nothing moves, the opening says refused, and the UI says why. This is the check the localnet test would have covered.
    - ✅ with a finding, 2026-12-30 05:16, epoch 3: right after R7's edge sell, a second sell of 0.001 SOL at 3%. The UI passed it, quoting 0.058534 USDC (at least 0.056777) against the epoch-start reserves. With the first sell counted, `quoteSwap` gives 0.047986, and the two together would pay out more than the 3.06 USDC the pool holds. Refused, nothing moved (shielded SOL 0.012603 before and after), and the toast was "Swap refused: nothing moved". ⚠️ **Refusal reason:** both min_out and the real-reserve check would refuse it, and the circuit doesn't say which. The app named min_out and advised "Allow more slippage, or wait for the next epoch", but more slippage can't help when the pool's out side is empty. `swapRefusalReason` doesn't model the range's real reserve. **Fixed:** `swapRefusalReason` now also finds the least earlier flow that would empty the out side's real reserve, so a ranged pool's refusal can read "range" ("wait for the next epoch") or, as R6 would now, "below your minimum, or the edge of the range", noting that more slippage helps only in the first case. Unit test from R6's numbers.
    - ✅ 2026-12-30 05:43–05:44, done from the app without bypassing it: in one epoch (11), sell A = 0.009 SOL filled (0.458723 USDC); sell B = 0.009 SOL was quoted as if first (0.458723) and sent. After A the circuit would pay 0.446428, so A + B = 0.9049 > the 0.755207 real quote. At 1% slippage (min 0.454135) B was refused, which minimum fill alone also explains; at 3% (min 0.444961, so only solvency can refuse) B was refused again, and the app said "…took the price to the edge of the pool's range, so the pool can't pay this fill. Nothing moved." Settle moved only A: price 50,839,446, reserves [103,956,531, 296,484], both equal to the spec. ⚠️ The tiny buy that opened epoch 11 (0.01 USDC) took about 3 minutes for its Arcium callback; the card said "Sent, but the encrypted result hasn't landed after 2 minutes…", then it filled at the quote and settled. The keeper had queued that epoch's settle 3 s after the swap, before the callback, and the settle still came out right.
- R7. **At the bound**: after a buy that leaves the real base near 0, the page shows the "at its top" pill. A further buy is refused, and a sell still fills. Needs a fill of about 3.28 USDC, which is within the cap in a fresh epoch.
    - ✅ 2026-12-30 05:16–05:17. Sold exactly the edge, 0.057297649 SOL (from `quoteSwap` and a chain read: out = 3,060,000, all of the real quote, under the 0.0637 SOL cap). The UI quoted "≈ 3.06 USDC", and the circuit filled it: **out equal to the whole reserve is allowed** (the R3 note). After the settle: price 50, reserves 108,397,011 lamports · 0 USDC, and the Range row shows the "at its bottom" pill. A further sell reads "More than the pool holds: this would take the price past its range." with the button disabled. A buy of 0.5 USDC (epoch 4) quoted 0.00976 SOL (`quoteSwap`: 0.009759979) and filled; after the settle the price was 51.437384 with 0.5 USDC in the pool. ⚠️ **Old refusal note:** R6's note stayed under the swap button after the settle, still advising "wait for the next epoch". While the next swap was in flight it switched to the generic list, because the app now remembered the new order instead of the refused one. **Fixed:** the note is hidden while a request is in flight. After a settle, a swap refusal from an earlier epoch reads "refused … in an earlier epoch" without the advice.
    - ✅ 2026-12-30 05:44–05:47, at the bottom rather than the top (the pool was already near 50). Sold 0.005940368 SOL, the largest amount whose quote is ≤ the real quote, quoted 0.296484 USDC = all of it: the circuit **allowed out = reserve** (the R3 open question) and filled. Settle: price exactly 50,000,000, reserves [109,896,899, 0]; the Range row shows "at its bottom"; the Liquidity card shows "The pool holds no USDC right now…" with the button disabled "The pool holds no USDC". A further 0.001 SOL sell: "More than the pool holds…", Swap privately disabled (this also covers R3's unchecked disabled-button case, with a wallet). A 0.1 USDC buy quoted 0.001974 SOL (spec 1,974,459) and filled; settle: price 50,282,146, reserves [107,922,440, 100,000], equal to the spec; "at its bottom" cleared and liquidity reopened. No console errors or warnings in the whole run. Dev wallet cost: 0.0227 SOL, of which 0.02 SOL is still in its shielded balance (0.0197 SOL · 1.4 USDC shielded on this pool at the end).
- R8. **Two-sided liquidity** on a ranged pool: an add at the reserve ratio mints shares pro rata on the *real* reserves (`provide_amm` is unchanged), and a remove pays out both sides pro rata. After R7 (one side near 0), an add needs both sides and is refused or corrected for the empty side.
    - ✅ with a finding, 2026-12-30 05:17–05:20. **One side empty** (epoch 4, priced against 0 USDC): typing either side of an add doesn't fill in the other, and the button stays "Enter an amount" with no reason given. Nothing can be sent, but the form doesn't say that the pool holds no USDC. ⚠️ **Add** (epoch 5, reserves 0.098637 SOL · 0.5 USDC): 0.05 USDC filled in 0.009863704 SOL, and the preview read 608,063 shares (9.09%), which is 10% of 6,080,631 on the real reserves. It landed exactly: reserves +0.009864 SOL and +0.05 USDC. **Remove** 100% (epoch 6): it paid 0.009864 SOL + 0.049999 USDC into the shielded balance, one base unit less than went in (rounding favours the pool), and the reserves went back to 0.098637 SOL · 0.500001 USDC. Then unshielded everything: 0.022362967 SOL (unwrapped) and 2.559999 USDC to the wallet. **Cost of R4–R8:** the wallet went from 4.873493 to 4.823172 SOL; 0.047637 SOL of that was net SOL sold to the pool, for 2.56 USDC. The rest, 0.00268 SOL, is the ledger's rent (about 0.0023) plus fees for 9 MPC steps. The pool ends at 51.437384 with 0.098637 SOL · 0.500001 USDC, so the LP positions (the deploy wallet's and Phantom's) are now mostly SOL. **Fixed:** with one side empty, the Liquidity card says "The pool holds no USDC" on the button, with a note saying why and that it reopens when a swap brings USDC back. Removing is blocked too, since the program refuses both (`NoReserve`).
    - ✅ Round trip again after R7, 2026-12-30 05:51–05:53, dev wallet `APoW…`, Playwright. Reserves 0.107922440 SOL · 0.1 USDC, 6,142,277 shares. **Add** 0.01 USDC: the form filled in 0.010792244 SOL and previewed 614,227 shares (9.09%). It landed exactly: the pool took 10,792,232 lamports (`ceil(minted·B/S)`, 12 under what was entered; the rest stayed shielded) and 10,000 USDC units, total shares 6,756,504, price unchanged at 50.282146. **Remove** 100% (epoch 15): it paid 10,792,231 lamports + 9,999 USDC units, as predicted, and shares went back to 6,142,277. The round trip cost the wallet 1 lamport + 1 USDC unit of rounding, left in the pool (reserves 107,922,441 · 100,001; price 50.282149, matching the spec). No console errors.
- R9. **Creator removal** after 2026-12-31 03:32 UTC: the deploy wallet takes its 5,960,403 shares back, both sides pro rata, leaving the 1,000 locked. Ask first. Then give the proceeds back to Phantom `2H89…aB4`.
    - ⏳ Not yet: the creator lock ends 2026-12-31 03:32 UTC. Note that after R7 the deploy wallet's shares are almost all SOL (the reserves are 0.107922 SOL · 0.100001 USDC after R8).

Order: C1–C10 cost nothing and can run as soon as the pool page is finished. C13 is the smoke test; C15, C16 and C20 are the likeliest to find real bugs. On the ranged pool, R1–R3 cost nothing; R4 is the smoke test; R6 and R7 are the likeliest to find real bugs.

## Steps (done; kept as the record)

### 1. Drain the v1 app pool (Sohil signs; about 0.0001 SOL in fees) ✅ 2026-12-25

Every signature here belongs to Phantom `2H89…aB4`, so Sohil does it in the browser. **The working-tree app speaks v2 only**, so it can't do this. Run the v1 app from `7017d76`:

```sh
git worktree add /private/tmp/shadegpt-v1 7017d76
cp app/.env.local /private/tmp/shadegpt-v1/app/.env.local   # don't print it
cd /private/tmp/shadegpt-v1 && pnpm install && pnpm --filter app exec next dev -p 3001
```

Then, in Sohil's browser at `localhost:3001`:
1. If the agent is running with `MARKET=shadepool`, stop it first, so it doesn't trade into the v1 pool.
2. **`/swap` → Settle now.** Epoch 1 has an unsettled order, and the ledger can't unshield until its `swap_epoch` (2) has settled. Settling may take more than one settle if the epoch hasn't reached `epoch_slots` (150 slots, about 1 minute).
3. **`/swap` → Unlock → Withdraw everything** shown, SOL and USDC. SOL arrives unwrapped. The custody vaults should end at 0.
4. **`/pool` → Remove** all of the reserve, SOL and USDC; v1's protocol LP can take the whole reserve. The reserve vaults should end at 0.
5. Optionally, **revoke the delegate** on the v1 ledger. It doesn't matter after the upgrade.
6. Check all 4 vaults read 0: re-run the read in § Checking state. Then remove the worktree with `git worktree remove /private/tmp/shadegpt-v1`, and stop the :3001 server you started.

### 2. Build the devnet program and measure it (free) ✅

From `solana/pool`, following README § Build, **without** re-running `arcium build`. The `.hash` files must match the `.arcis` files you will upload in step 4.

```sh
for f in build/*_v2.arcis; do n=${f%.arcis}; node -e 'const [h,f]=process.argv.slice(1);const c=require("crypto"),fs=require("fs");const a=Buffer.from(JSON.parse(fs.readFileSync(h))).toString("hex"),b=c.createHash("sha256").update(fs.readFileSync(f)).digest("hex");console.log(a===b?"ok":"MISMATCH",f)' $n.hash $f; done
anchor build --ignore-keys                         # devnet build: no localnet feature
mkdir -p target/devnet && cp target/deploy/shade_pool.so target/idl/shade_pool.json target/devnet/
ls -l target/devnet/shade_pool.so                  # size to quote
anchor build --ignore-keys -- --features localnet  # restore the localnet build
```

- Check the ELF `e_flags` at offset 48 are `0x3`, i.e. SBPF v3: `xxd -s 48 -l 4 target/devnet/shade_pool.so`.
- Check the devnet IDL has the devnet address and **no** `set_price` instruction.
- `target/devnet/` currently holds the v1 build (806,320 bytes, sha256 `6cbb8a56…`). Copy it aside first if you want to keep it.

### 3. Upgrade the program (ask first; about 0.21 SOL kept, about 2.28 SOL held temporarily) ✅ 2026-12-25, 882,912 bytes, about 0.197 SOL kept

Measured rent on devnet 2026-12-25: about 0.0026 SOL per KB, much lower than the older README figures. The **localnet** v2 build is 886,160 bytes. If the devnet build is about the same:

| | SOL |
|---|---|
| Program data extension, 806,320 → about 886,160 bytes. Permanent, it stays in the program account | **about 0.206** |
| Upgrade buffer: written, then closed by the upgrade, with its lamports returned to the payer | about 2.282 held, then returned |
| Transaction fees for writing the buffer (about 900 writes) | about 0.005 |

- **The deploy wallet holds 0.379 SOL, so it needs a top-up of about 2.2–2.3 SOL first.** Sohil sends it from Phantom `2H89…aB4`. Recompute from the measured `.so` size: `getMinimumBalanceForRentExemption(len + 45)` minus the current 2.0767.
- Solana CLI 4.4.2 **auto-extends** program data on an upgrade (`--no-auto-extend` turns that off), so a separate `solana program extend` isn't needed.

```sh
solana program show FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo --url "$RPC" | sed -E 's#api-key=[^ &"]*#api-key=***#g'   # authority must be 4SQP…
solana balance --url "$RPC" | sed …                 # before
solana program deploy target/devnet/shade_pool.so \
  --program-id ~/.config/solana/shade_pool-devnet.json \
  --buffer ~/.config/solana/shade_pool-devnet-buffer.json \
  --url "$RPC" --use-rpc 2>&1 | sed -E 's#api-key=[^ &"]*#api-key=***#g'
solana balance --url "$RPC" | sed …                 # after: should be about 0.21 below "before"
```

- **If the write fails partway:** re-run the same command; the buffer keypair resumes. If you abandon the upgrade, `solana program close <buffer address> --url "$RPC"` returns the buffer's rent.
- **Verify:** `solana program dump` the program and compare its sha256 with `target/devnet/shade_pool.so` (strip trailing zero padding, as the v1 check did).

### 4. Publish `shade-pool-circuits-v2` (ask first; free) ✅ 2026-12-25

Do this **before** creating the comp defs: the nodes fetch from the URL the program pins.

```sh
cd solana/pool/build && shasum -a 256 deposit_v2.arcis swap_v2.arcis provide_v2.arcis settle_epoch_v2.arcis withdraw_v2.arcis > /private/tmp/…/scratchpad/SHA256SUMS
gh release create shade-pool-circuits-v2 --prerelease --target <commit with the v2 circuits> \
  --title shade-pool-circuits-v2 --notes "Arcium 0.20.0-rc.4 circuits for shade_pool v2 (user reserve shares). Pinned by hash in the program." \
  deposit_v2.arcis swap_v2.arcis provide_v2.arcis settle_epoch_v2.arcis withdraw_v2.arcis /private/tmp/…/scratchpad/SHA256SUMS
```

- v1 was released the same way: prerelease, target `main`, 4 files plus `SHA256SUMS`.
- `provide_v2.arcis` is 11.2 MB. On devnet it's an off-chain source, so the 10 MiB raw-circuit chunking that localnet does doesn't apply.
- Afterwards, download each asset and check it against `SHA256SUMS`.

### 5. Run the v2 suite on devnet (ask first) ✅ 2026-12-26, 13 passing, 2 pending (fifth run)

What the first v2 run creates, all new because the pool seed is now `pool_v2` and the ledger PDA includes the pool:
- the 5 `_v2` comp defs (permanent);
- 2 `pool_v2` pools with 4 vaults each, for the same fixture mints;
- 4 new 777-byte ledgers, about 0.0023 SOL each;
- the fixture signers are reused.

**Estimate about 0.05–0.08 SOL, mostly rent that can't be recovered**, plus about 0.003 SOL in fees and Arcium step fees. Measure before and after.

```sh
cd solana/pool
cp target/idl/shade_pool.json /private/tmp/…/scratchpad/shade_pool.localnet.json      # back up the localnet IDL
cp target/devnet/shade_pool.json target/idl/
ARCIUM_CLUSTER_OFFSET=456 ANCHOR_PROVIDER_URL="$RPC" ANCHOR_WALLET=~/.config/solana/id.json \
  POOL_REFUND_TO=2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4 \
  caffeinate -i npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool.ts 2>&1 | sed -E 's#api-key=[^ &"]*#api-key=***#g' | tee /private/tmp/…/scratchpad/devnet-v2.log
cp /private/tmp/…/scratchpad/shade_pool.localnet.json target/idl/shade_pool.json      # restore
```

**Expect:**
- the comp-def lines say `circuit source off-chain https://github.com/s-singh18/shadegpt/releases/download/shade-pool-circuits-v2/…`;
- each MPC step takes about 3.5 s;
- the escape hatch and the u64-overflow test are skipped;
- the LP exit and the end-of-run withdrawals run.

**The v1 devnet run** got 12 passing, 2 pending. v2 adds the provide cases, so expect more.

**Failures:**
- `OffChainCircuitHashMismatch`: the release and the build disagree. Don't touch the tag; publish `-v3`, bump `CIRCUIT_BASE_URL`, rebuild and upgrade again. Ask first, since that's another buffer.
- A stalled computation: report it, and don't retry in a loop.
- `PriceTooOld`: rerun once.
- The fixtures file: `~/.config/solana/shade-pool-devnet-fixtures.json` (version 1, 4 mints, 7 signers) is reused unchanged by v2.

### 6. App round trip (Sohil drives Phantom; about 0.02 SOL of rent) ✅ 2026-12-26 to 12-28, except the second account (§ Still to test 14–15)

Run the working-tree (v2) app. `/pool/sol-usdc` → **Pool admin (protocol LP)**:
1. **Create pool** (`DEVNET_APP_POOL_PARAMS`). The creator, `2H89…`, becomes the LP. Rent is about 0.005 SOL for the pool plus 4 vaults, and the program can't return it.
2. **Add** SOL and USDC to the reserve. This mints the protocol's shares at 1 share per quote unit.
3. **Start first epoch.**

Then check, writing down what each screen shows:
- **Shield** SOL and USDC into custody. The first shield creates the v2 ledger, about 0.0023 SOL.
- **Provide** custody → reserve on the Provide tab. After the epoch settles: custody is down, reserve shares are up, and the estimate roughly matched.
- **A second account swaps.** That's a second Phantom account with its own shield and swap, or a fixture signer through a script. Settle. Share value rises: the chart, and the share value tile.
- **Withdraw** reserve → custody as SOL, then as USDC. Then **Unshield**, which waits for the epoch of the last swap or provide.
- **Account drawer:**
  - "Trading account (private)" shows custody and reserve;
  - "Agent access" sets the ledger delegate (`can_provide` stays off);
  - if the old `shade_vault` holds a balance, **Move to private** shields it in one transaction.
- **Agent:** `CHAIN=solana MARKET=shadepool EXECUTION_ENABLED=1` (plus `POOL_KEEPER=1` to settle on a timer). Its reserve position is reported but never traded.

`/pool` should list SOL/USDC, with your position once unlocked.

### 7. Give back

- After the upgrade, sweep what's left of the top-up from the deploy wallet back to `2H89…aB4`. Ask how much to keep for later runs; keeping about 0.3 SOL was the earlier pattern. ✅ 2026-12-29: 1.931606109 SOL sent (`2X84b3znX45kaSJtUcRhUHyu4rGxxHK75j7R8VLbrCDZdGMdUUWwKCCcDdjNQSLf1jXh7fVYp7RkW3RfdTbtCQAW`). The deploy wallet keeps 0.299995 SOL. The agent key (0.0499) and keeper (0.0100) keep theirs for later agent runs.
- **What it all cost:** the upgrade kept about 0.197 SOL more of program rent (0.2016 with fees); the 5 suite runs about 0.0357; the app round trip about 0.0098 from Phantom in rent and fees, plus 0.01 sent to the keeper.
- Computation rent is claimed after each step: the suite logs it, and the app keeps unclaimed offsets in `localStorage`.
- When devnet testing is finished: run the suite once with `POOL_SWEEP_ALL=1` to empty the fixture signers.
- The v1 accounts, `pool_v2` pools, ledgers and comp defs can't be closed. `close_ledger` and `close_pool` remain open follow-ups.

## Checking state

The read-only checks used for this handoff: the program-data size, wallet balances, each pool's vault balances by mint, and the program's accounts decoded with `target/devnet/shade_pool.json`. Before the upgrade that file is the v1 IDL; after step 2 it's the v2 IDL. Rewrite them as a short `node` script in the scratchpad, using `solana/pool/node_modules/@solana/web3.js`, `@solana/spl-token`'s `TOKEN_PROGRAM_ID` and `@anchor-lang/core`'s `BorshAccountsCoder`. The fixture mints are stored as **secret keys**: derive their public keys with `Keypair.fromSecretKey` and never print the secret.

## Afterwards: records to update

- `solana/pool/README.md`: the status block ✅ 2026-12-28; § Real clusters (program size and rent) and § Test from the app (Pool admin, Shield/Unshield, the Add tab, the agent's re-seal wait) ✅ 2026-12-29.
- `ROADMAP.md`: ✅ done 2026-12-28 (v2, M4 and price posting moved to Completed; the remaining checks are one Next-up item).
- `docs/handoff-confidential-swap-pool.md`: the M4 status line. ✅ 2026-12-28
- This file: mark each step done, with the real costs. ✅ 2026-12-29
- Memory `shade-pool-decisions`: only if a decision changed.
- `pnpm typecheck` and `pnpm test` before calling it done.
