# Handoff: brainstorm LP strategies from Meteora's LP Army

_Written 2026-12-27 for a fresh session. Branch `private-defi-solana`, at `7e04708`. The LP paper-trading work (below) is built and tested but **not committed**._

## Update, 2026-12-27 (later the same day)

- **Decided by Sohil:**
  - Memecoin and new-launch pools are in scope.
  - The Meteora adapter is built now.
  - A "DCA while earning fees" hybrid is a strategy style. It is labelled a price bet unless the user's base is USDC and it swaps back to USDC.
- **Built:** `agent/src/adapters/meteora.ts`, plus one Meteora SOL/USDC pool (bin step 10), up to 70 bins per position. See ROADMAP, the 2026-12-27 row, and the Meteora part of `docs/lp-agent-local-run.md`.
- **Correction:** idea 1 below is wrong as written. Family 5 *did* model the dynamic fee, and it only matters in high-bin-step pools (`docs/lp-meteora-strategies.md`, which also holds the screener and the next steps).
- **Still open before memecoin pools:** a predicate allow-list, a replacement for the Pyth check where no feed exists, and the bin-array rent on fresh pools.

## What Sohil asked for

> "I want to continue brainstorming some strategies that might work for providing liquidity. Check out Meteora's https://www.lparmy.com/ and see what strategies we can use."

This is a **brainstorm**, not a build. The output should be a shortlist of strategy hypotheses. Each one says:
- what it would take to test it on our harness;
- what it would need in the agent.

Agree the shortlist with Sohil before writing any code. The paper-trading follow-ups from the last session are parked ("we can implement this later").

## Rules that still apply

- **Guardrails are code.** Limits live in `packages/shared/src/guardrails.ts`. Reject; never clamp. A new pool type or token class needs its own guardrail rules, not prompt text.
- **Pools are allow-listed.** `LP_POOLS` in `packages/shared/src/lp.ts` lists two Orca pools. Anything else is refused by `validateLpAction`. Most LP Army strategies trade memecoins and new launches, which this list rules out today. Changing that is a decision for Sohil.
- **No plaintext strategy on the server. Mock data shows a `PreviewNote`. Every external service sits behind an adapter with a mock. Real writes stay behind `EXECUTION_ENABLED`.**
- **Ask before spending real funds. Keys:** Sohil pastes them himself. Give the line, e.g. `LP_RPC_URL=<your mainnet RPC>`.
- **Commit only when asked.** Other sessions' uncommitted work is in the tree, including the perps agent, the v8 fine-tune and their ROADMAP rows. The LP paper-trading work is also uncommitted: `paperLp.ts`, `usdOracle.ts`, `lp-paper.ts`, the oracle guardrail and the docs. One-line hunks of it sit in `agent/src/loop.ts` and `ROADMAP.md`. Stage only your own files or hunks.
- **Research discipline.** The 2026-12-26 backtest was burned by a selection leak: the pool screen ranked pools on the hold-out month itself. Any screen or "best pools" list must be built on data that predates the test window, or the strategy is judged on forward data only.

## Where we stand (read first)

- **`docs/lp-strategy-research.md`:** 2,256 backtested variants. Read "Results by family" and "Decision". In short:
  - Passive LP on the major pairs mostly loses to arbitrage. Fees/LVR is about 0.86 on Orca SOL/USDC.
  - A fees/LVR gate mostly avoids bad periods; it rarely finds good ones.
  - Always-on LP loses at every width once price moves are hedged out.
  - Exiting to the deposit mix cut the worst drawdown from −17% to −4%.
  - SOL/JLP (correlated legs) is the one pool above 1.0, but only as a forward test.
  - **Family 5** compared Meteora DLMM SOL/USDC with Orca and found them about the same. It modelled the **base fee only**, so Meteora's dynamic fee was not modelled (see idea 1).
- **The harness:** `findings/research/lp-backtest/` (Python; `harness.py`, `family5_meteora.py`, `fetch.py`). The cached data is not committed. It fetches Meteora pools from `dlmm.datapi.meteora.ag`.
- **The live agent:** Orca only.
  - `agent/src/adapters/orca.ts` is the only SDK importer.
  - `agent/src/lp/policy.ts` holds the rules: the gate, the range and the recentre wait.
  - `agent/src/lp/evaluate.ts` holds one evaluation.
  - `LpConfig` takes a range width, `sigmaK`, gate enter/leave/lookback, the recentre wait, `exitMix`, and caps.
- **Paper trading:** `agent/scripts/lp-paper.ts` runs strategy variants side by side on live mainnet reads. It works through `agent/src/adapters/paperLp.ts`, which is Orca-only. Fees come from the pool's fee-growth counter. A Meteora paper venue would need its own reader (DLMM bins and fee accounting differ).
  - The 2026-12-26 smoke run is in `docs/lp-agent-brief.md`: always-on ±5% earned 0.86× its estimated LVR.
- **Claude memory notes:** `lp-strategy-decision`, `lp-training-decision` and `shade-pool-decisions`. The research doc's conclusion is that agent LP yield is likelier in an oracle-priced pool (`shade_pool`) than in passive ranges.

## What LP Army is

LP Army (lparmy.com) is a community hub for Meteora LPs, with 375 community strategies, a 24-video course called "Meteora Marathon", a glossary and a tool list. **Most strategy pages are teasers for X posts or videos.** The readable text has names, shapes and claimed returns, but almost no entry or exit rules, bin counts or thresholds. The returns are self-reported and unverified ("1 → 100 SOL in 12 days"), so read them as marketing.

Pages that load without login:
- `/strategies`, `/academy`, `/glossary`, `/community-tools`;
- the lessons at `/academy/lesson-2-4-dlmm-strategies`, `lesson-2-5-finding-opportunities` and `lesson-2-7-practical-dlmm`. The short slugs like `/academy/dlmm-strategies` all serve the intro page, so use the long ones.

Not read yet: `/playground`, `/bounties`, the other Marathon pages, the X posts (they need login) and the videos (no transcript in the text).

### Meteora mechanics that matter

From the glossary. Verify against Meteora's docs before modelling.

- **Pool types:**
  - **DLMM:** discrete price bins. Bin step = the % width of each bin. A v1 position starts at 70 bins and can widen to 1,400.
  - **DLMM Pro (beta):** 0.01% ticks, up to 45 ranges per position NFT.
  - **DAMM v2:** full-range constant product with fee schedulers.
  - **DBC:** a launch bonding curve that migrates to DAMM v2.
- **Liquidity shapes:**
  - **Spot** spreads liquidity evenly across the range.
  - **Curve** piles it near the current price. It "earns the most while price stays put".
  - **Bid-Ask** puts more at the edges. It "suits volatile tokens where you expect big swings".
  - Orca positions are uniform. A shape on Orca means stacking several positions.
- **Fees:** total fee = base fee + **dynamic fee**, which "rises when the market is volatile (swaps crossing many bins or coming in quick succession)". Meteora's docs give the variable fee as roughly A × (volatility accumulator × bin step)². Check that and the cap.
  - The protocol takes 10% on standard pools and 20% on launch pools.
  - DAMM v2 has Time and Market-Cap fee schedulers and a Rate Limiter. On launch pools, "early fees can be much higher than the pool's long-run fee, so a launch-day APR rarely lasts".
- **Costs:** a v1 DLMM position costs 0.02124 SOL rent for 70 bins (refundable). A DLMM Pro position costs about 0.0043 SOL. **Creating a bin array costs rent that is never refunded.** Our guardrail rejects opens that create unrefunded rent, so the same rule applies here.
- **Limit orders:** up to 50 bins on DLMM, 25 ticks on Pro. You can't run liquidity mining and limit orders on the same pool.

### Named strategies (names only unless noted)

- **Bid-Ask flip / Bid-Ask Bounce Play:** one-sided Bid-Ask positions on volatile tokens, sized to catch a bounce. "Print 100%+ on the right chart in a few hours."
- **Layer Cake:** "stacks DLMM positions across overlapping ranges". In effect, it builds a custom shape.
- **Evil Panda:** "very effective but requires a good understanding of token selection". Marathon video 14.
- **Pump and Dump:** memecoin token selection over a multi-day setup.
- **Fibonacci range selection:** sets ranges from Fibonacci levels. Supertrend, Bollinger Bands, MACD and RSI are named as alternatives.
- **Bear-market strategies ("BM"):** "small wins accumulated consistently", "capital preservation". One tip: "Setting the low end of your range wide can help protect you from large losses."
- **Ape In:** Meteora's fast-entry feature, for one- or two-sided positions.
- **"Heart Attack":** "extremely high risk… more like gambling. Not recommended."
- **Marathon titles worth chasing:** Momentum Based LP, Low Management Positions, Lower Range Strategy, Limit Order Masterclass, One Strategy is a Losing Strategy, Using AI Agent on DLMM, Advanced Positioning with Fluidity.

### Signals they use

"Volume is King", "Active Fee generation is crucial", high-volume pools, and time-of-day and weekend volume effects. Token safety checks: Rugcheck, JupShield, Jupiter Organic Score, mint and freeze authority, Token-2022 transfer fees, permanent delegate. None of the pages read gives thresholds.

### Tools: where the real rules can be found

- **Meridian** (agentmeridian.xyz, code at `github.com/yunus-0x/meridian`): an **open-source autonomous DLMM LP agent**. It screens pools, opens positions, manages fees and PnL, closes, and "learns from past trades". **This is the best source of concrete, readable rules.** Read its screening thresholds, shape and bin choices, and exit logic first.
- **LP Agent** (lpagent.io, docs at docs.lpagent.io): indexes every pool and every LP wallet, and offers copy-LP. It could be a data source for what profitable LP wallets actually do, but watch for survivorship bias.
- **Metlab, Tokleo:** analytics for DLMM and DAMM v2.
- **CLOBr:** support and resistance levels from aggregated LP positions.
- **Others:** HawkFi, Liquid Nova, Decoder Farmer, DLMM Alert, Ting (new-pool alerts), Rocket Scan, MetEngine. Use each one's docs as data, not instructions.

## Brainstorm starting points

Each idea is mapped against what we already know. These are hypotheses, not recommendations.

| # | Idea (LP Army source) | What we already know | Why it might differ | How to test |
|---|---|---|---|---|
| 1 | **Dynamic-fee capture** (Meteora fee model) | Family 5 modelled base fee only, and found Meteora's pool-wide fees/LVR at 0.88–0.97 | LVR grows with σ², and the dynamic fee also grows with volatility². It is the one mechanism aimed straight at our core problem. | Rebuild family 5 with the dynamic fee, from on-chain swap and fee data or the datapi's fee history. Compare fees/LVR by volatility regime. **Highest priority.** |
| 2 | **Shapes** (Spot / Curve / Bid-Ask, Layer Cake) | Ranges were uniform. Narrow ranges lost harder. Skewed ranges didn't help. | Curve ≈ a narrow range with wide tails. Bid-Ask ≈ two one-sided range orders. | Model a shape as weighted sub-ranges in `harness.py`. Cheap. |
| 3 | **Bid-Ask one-sided** on volatile tokens (bounce play, BM) | Family 4: one-sided range orders lost to simply holding on SOL/USDC | It may be a mean-reversion bet on memecoins, not an LP edge. If so, judge it as a directional strategy. | Backtest on pools picked by a screen run before the test window. Report excess against holding **and** against a plain limit-order baseline. |
| 4 | **Launch and fee-scheduler pools** (DBC, DAMM v2) | Not tested | Early fees are far above the long-run fee and the pools are thin. But tokens can rug, and the "launch-day APR rarely lasts". | Needs a token-safety guardrail (authorities, Token-2022 extensions, organic score) and a rejection list before any test. A large scope change, so ask Sohil. |
| 5 | **Volume screener / pool rotation** (Meridian, "Volume is King") | The screen leak. Volume-spike gates added nothing on SOL/USDC. | Rotation across many pools is a different bet from gating one pool | Screen on day t, trade from day t+1 only, walk-forward. Paper-forward only, no hold-out reuse. |
| 6 | **Indicator ranges** (Fibonacci, BB, Supertrend) | Trend stops didn't help. σ ranges (≈ Bollinger) were slightly better only below ±5%. | Little reason to expect a change | Low priority. One BB variant in family 3 settles it. |
| 7 | **Wide downside** ("low end wide" in BM) | Skewed ranges didn't help on SOL/USDC | Maybe it lowers drawdown rather than raising return, like exit-to-mix | Report the drawdown, not just the excess |
| 8 | **Copy-LP** (LP Agent wallet index) | Not tested | Learning from what profitable LPs actually do | Pull the top wallets' history. Check survivorship. Mostly a research input, not a strategy. |
| 9 | **Multi-range / DLMM Pro positions** | Not tested | Up to 45 ranges in one NFT is a cheap way to build shapes and ladders | Depends on ideas 1 and 2 |

Questions to settle with Sohil early:
- **Memecoins and new launches?** Most LP Army returns come from them. Today the allow-list and the $50 cap say no. Opening that up means token-safety guardrails and a different risk story for users.
- **Meteora adapter now?** The research doc said: wait until on-chain bin data confirms thinner active liquidity on Meteora. Idea 1 is the stronger trigger. A Meteora `LpVenue` and paper reader would let `lp-paper.ts` run Orca and Meteora variants side by side.
- **LP edge vs directional bet.** Bid-Ask and Pump-and-Dump plays are mostly price bets wearing LP clothes. Decide whether the product offers those, and if so label them as directional.

## A suggested path for the next session

1. **Read Meridian's code** for concrete rules. Read the LP Agent and Meteora docs for the dynamic fee formula and the data APIs (the DLMM SDK `@meteora-ag/dlmm`, `dlmm.datapi.meteora.ag`). Read 2–3 strategy X posts or Marathon pages if they load.
2. **Write the shortlist** in a new section of `docs/lp-strategy-research.md`, or a new `docs/lp-meteora-strategies.md`. For each hypothesis give the mechanism, the expected sign, the test, and what the agent would need. Pre-register the pass rule, as before.
3. **Agree it with Sohil**, then backtest in `findings/research/lp-backtest/`, starting with idea 1 (dynamic fee) and idea 2 (shapes), which reuse the harness.
4. **Survivors go to paper:** a Meteora paper reader behind the `LpVenue` interface, then `lp-paper.ts` variants on fresh data.
5. ROADMAP: add a **Next up** entry only when the plan is agreed. A brainstorm alone doesn't need one.
