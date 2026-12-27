# Launch LP inside the privacy pool

_Written 2026-12-27. **Status: exploration. Nothing here is decided and nothing is built.**_

Audience: Sohil, and any session working on `solana/pool/` or `agent/src/adapters/meteora.ts`.

The question: should launch-pool and memecoin LP eventually run inside the SHLP privacy pool —
a contract-owned position giving users an anonymity set — rather than from a per-user local wallet?

The short answer is that it is the right shape for the privacy goal, that it breaks four things in
`shade_pool` as it stands, and that one of those breaks turns the memecoin oracle problem from a bad-trade
risk into a theft primitive. It should be staged, not attempted in one step, and step 1 needs no contract
at all.

Read alongside the Meteora LP strategies write-up (the strategy evidence and the screener), kept
local (out of the repo: `findings/lp-meteora-strategies.md`), and the custody rules in `funded-subaccount-custody-decision` and `shlp-pool-noncustodial`.

---

## 1. The load-bearing constraint: `reserve_value`

[`solana/pool/programs/shade_pool/src/lib.rs:1241`](../solana/pool/programs/shade_pool/src/lib.rs#L1241):

```rust
fn reserve_value(&self, reserve_base: u64, reserve_quote: u64, price: u64) -> Result<u64> {
    let base_value = (reserve_base as u128) * (price as u128) / (self.base_scale as u128);
    u64::try_from(base_value + reserve_quote as u128).map_err(|_| PoolError::Overflow.into())
}
```

Two token-account balances and a price. The reserve **is** the two PDAs at `[RESERVE_SEED, pool, mint]`
(`lib.rs:1536-1538`), both with `token::authority = pool`.

Every economic function in the program hangs off it:

| Function | Line | What a wrong `reserve_value` does |
|---|---|---|
| `shares_for_value` | `907` | mints shares at the wrong NAV |
| `shares_to_burn` | `917` | burns the wrong number on withdrawal |
| `refresh_share_value` | `1261` | wrong NAV on the card |
| `record_nav` | `1277` | wrong NAV history |
| `freeze_exit_nav` | `1285` | wrong exit value per share |
| `split_value` | `1295` | pays out the wrong amount in exit mode |

A Meteora DLMM position is not in those two accounts. So the moment the pool deploys reserve into Meteora,
`reserve_value` under-reports by the deployed amount — and under-reported NAV is not a display bug. It is a
**mint-cheap-and-dilute primitive**: deposit while the assets are "missing", mint shares against the
understated reserve, and take a pro-rata slice of the deployed position for nothing. Over-report and
withdrawers drain it instead.

**Therefore:** a contract-held DLMM position has to be valued **on-chain, in the same instruction, from
accounts the program reads itself** — the position account plus its bin arrays. The math is deterministic
(bin liquidity and the active bin give exact token amounts) but it has to be exact, and it is a hard
prerequisite for everything else in this document. There is no version of this that works with an
off-chain valuation supplied by the keeper: that would put the keeper back in the trust path the rest of
the program is carefully built to keep it out of.

## 2. Why memecoins are a different severity class, not an increment

Valuing a DLMM position in quote terms needs a price for the base token, because the position's
composition depends on where spot sits relative to the range. A position whose range is entirely below
spot is all quote; entirely above, all base; straddling, a mix determined bin by bin.

For SOL that price is the pinned Pyth feed (`lib.rs:983`, `PYTH_RECEIVER_ID`, with the **feed id** pinned
rather than an account address — which is what keeps `refresh_price` at `lib.rs:269` permissionless).
For a launch token there is no Pyth feed, and the only available price is the pool's own, which is
exactly what an attacker controls.

This is a different kind of problem from the one already recorded in ROADMAP's Next up:

- **In the per-user wallet case,** a manipulated price causes a bad trade. The loss lands on the person
  who chose the strategy, bounded by their own position.
- **In the pool case, the price is an input to a NAV function over other people's money.** Push the base
  token's price, mint shares against the inflated position, push it back, redeem. The pool pays the
  difference. You do not have to be a user of the strategy to extract from it — you need the token's
  price and a block.

So pooling does not merely inherit the oracle problem. It promotes it to *the* problem. A non-Pyth price
source that is good enough to gate a trade (a Jupiter route price, several pools agreeing) is **not
automatically good enough to price NAV**, because the attacker's payoff is no longer bounded by their own
capital at risk.

## 3. The pooling inversion: user privacy up, strategy privacy down

This is the part that cuts against the premise, and it is worth stating plainly.

A contract-owned position hides **which user** and **how much per user**. That is real, and it is more than
per-user implicit accounts can offer — a DLMM position is a public on-chain object with a visible owner, so
only a shared owner hides the owner.

It does not hide **what the strategy did**. The pool's own transactions publish, in real time, from one
well-known address: which launch pool, which bin range, what size, when.

For launch farming that is precisely the asset. The valuable secret is the signal — which pools, at what
moment — not the identity of the person holding it. So:

- pooling is **right** for user privacy,
- and **wrong** for strategy privacy,
- in a strategy where the edge, if any, lives in strategy privacy.

It also creates an attack surface that a private wallet does not have. Once the pool's address is known,
an adversary can deploy a pool engineered to pass the screen, wait for the contract to provide liquidity,
and take the other side. The screen is public in this repo; the pool's address would be public on chain.
That is a targeted adversary with a known, funded, rule-driven counterparty — a much better position than
sniping an anonymous wallet.

Mitigations exist — randomised sizing and timing, many simultaneous positions, decoy opens — but each one
degrades the strategy to hide it, and none are free. A fund that is deliberately unpredictable is a fund
deliberately off its own signal.

**Reading:** the pool is justified when the thing being protected is *who is providing*, not *what is being
provided into*. For launch farming those come apart.

## 4. Exit mode pays out near zero

`split_value` (`lib.rs:1295`) is documented as paying "never more than the reserve holds; the shortfall, if
any, is not paid". `exit_withdraw` (`lib.rs:811`) and `exit_redeem` (`lib.rs:837`) pay from the reserve
token accounts.

Deployed liquidity is not held in those accounts. So the Arcium cluster-stall escape hatch — the thing that
makes the whole encrypted-ledger design acceptable under `arcium-cluster-exit-decision` — would pay out
roughly the undeployed buffer and strand the rest, exactly when the keeper is by assumption not running.

The fix should follow a pattern this program already chose once. `refresh_price` is permissionless with the
feed pinned, so no keeper sits in the trust path. The same shape applies here: a **permissionless
`force_close_position`**, callable by anyone once the pool is in exit mode, which closes a DLMM position
back into the reserve accounts. Not a keeper obligation, because in exit mode the keeper is the thing that
has failed.

A deployed-fraction cap with a mandatory undeployed buffer is a weaker complement, not a substitute: it
bounds the shortfall, it does not remove it.

## 5. Pools are per-pair, so this is a different object

`seeds = [POOL_SEED, base_mint.key().as_ref(), quote_mint.key().as_ref()]` (`lib.rs:1529`).

A `shade_pool` is one pair. "Allow memecoins" therefore cannot mean a `shade_pool` per memecoin — each
would need `init_pool`, seeded liquidity, a pinned feed, and circuits pinned by name and hash
(see the `_v2` naming note at the top of `encrypted-ixs/src/lib.rs`). That is not a strategy, it is a
deployment per token.

So the privacy vehicle for launch LP is necessarily a **different object**: a single-asset (USDC) fund
whose keeper deploys reserve into many *external* DLMM positions, with shares in the fund rather than in a
pair. `shade_pool`'s reserve-share machinery is a good model for it, but it is not the same program, and
trying to make it the same program is how the per-pair seeds get worked around badly.

**One flag, not an argument.** The existing non-custodial-contract decision resolves the *custody*
question, and it still does here — the contract holds, the operator cannot drain. It does not resolve the
*pooled-vehicle* question. `shade-pool-decisions` already gates mainnet providing on counsel for passive
SOL/USDC market-making. Discretionary deployment of other people's USDC into memecoin LP, for a pro-rata
return, decided by a manager, is a harder version of that conversation rather than an easier one. This is
Sohil's call with counsel; it is recorded here so it is not discovered late.

## 6. The economics, with the numbers that were missing

Two measurements landed on 2026-12-27 and they bound the design.

**Units (checked).** Meteora datapi's `fee_tvl_ratio` is a **percent of TVL per period**, not a fraction.
Verified on SOL-USDC: `fees.24h / tvl` = 0.726 % and the field reads `0.726`. The screener's accepted launch
pools sit at 1–6.5, i.e. **1–6.5 % of TVL per day pool-wide** — not 300 %, which a fraction reading implies.
The 30–100x premium over SOL/USDC holds; the absolute level is 100x lower than it first looked.

**Unrefunded rent sets a floor on position size.** `agent/src/adapters/meteora.ts:122` measured a bin array
at **0.052 SOL, never refunded**, plus a bitmap extension on fresh pools. The 0.042 SOL position rent *is*
refundable. At SOL $61 that is $3.17 per array, and a 70-bin range can cross a boundary and need two.

| Position | Unrefunded rent | Days in range to clear it at 3 %/day |
|---|---|---|
| $5,000 | 0.06 % | ~30 min |
| $2,000 | 0.16 % | ~1 h |
| $500 | 0.6–1.3 % | ~5–10 h |
| **$50** (`LP_LOCAL_WALLET_CAP_USD`) | **13.8 %** (0.113 SOL) | **~4.6 days** |

Launch farming means *fresh* pools, so this is paid on nearly every open rather than occasionally.

**Decided 2026-12-27 (Sohil): allow the higher rent, keep the $50 cap.**
`LP_UNREFUNDED_RENT_ALLOWANCE_SOL` is gone, replaced by `LP_MAX_UNREFUNDED_RENT_SOL = 0.12` per action plus
a strategy lever `maxUnrefundedRentPct` (default 15 %, ceiling 25 %) priced at Pyth SOL; no SOL price
refuses any rent. Details and the breakeven table are in the Meteora LP strategies write-up, kept local (out of the repo: `findings/lp-meteora-strategies.md`).

This went the other way from what §8 below recommends, which was to raise the position rather than the
allowance. The residual concern is stated once and not re-argued: at the $50 cap a position must stay in
range and earning for roughly **5 days** to clear a 15 % rent at a 3 %/day pool-wide fee rate, and launch
pools are precisely where fee rates decay fastest. That is now a **measurement rather than an argument** —
`findings/research/lp-screener/followup.py` already tracks `fee_tvl_ratio` and price per pool over time, so if
the median accepted pool decays past breakeven inside about two days, the position-size question returns on
its own. Until then the decision stands and nothing here blocks it.

**The pooling argument this strengthens.** Whatever the per-wallet answer, rent is a *fixed* cost per
position and pooling amortises it: one contract-held position funded by many users pays the bin arrays
once. At $5,000 the cost is 0.06 % and disappears; at $50 it is 13.8 % and dominates. **This is the
strongest argument for the pool in this document, and it is economic rather than private** — it survives
even if §3's privacy inversion means the anonymity set is worth less than it first appears.

## 7. What privacy the pool actually buys

| Tier | Hidden | Delivered by |
|---|---|---|
| L1 | which user sent an order | encrypted ledger, already built |
| L2 | per-user amounts | `Enc<Mxe, Balances>`, already built |
| L3 | that a given person is in the strategy at all | the shared contract owner — **this is what pooling adds** |
| — | **which pools the strategy entered, and when** | **nothing. Published by the pool's own transactions.** |

The last row is not a gap to be closed; it is inherent to providing liquidity on a public AMM. Any design
in which the strategy transacts on Meteora publishes the strategy. Pooling changes who is visible, never
what is visible.

## 8. Recommended staging

Ordered so the hardest problem — pricing an un-oracled position — is solved where a mistake is cheapest.

**Stage 0 — now, no new contract.** Run launch LP from a local wallet, through the platform, with the
screener and the predicate allow-list. This is the scope Sohil originally described. A wrong price costs
the person who chose the strategy. It is also the only way to learn whether the strategy works at all.
Requires: the non-Pyth price replacement already in ROADMAP. The rent question in §6 is decided
(2026-12-27); whether the $50 cap survives contact with real fee decay is now a measurement the screener
will answer.

**Stage 1 — pool, oracle-backed bases only.** SOL and anything with a real Pyth feed. Builds and proves the
on-chain DLMM valuation (§1), the NAV path, and permissionless force-close (§4) against a price that cannot
be pushed. No theft vector exists while this is being debugged, which is the entire point of doing it in
this order.

**Stage 2 — memecoins in the pool.** Only once there is a valuation for an un-oracled position that holds
up against an attacker whose payoff is not bounded by their own capital (§2). Plus the counsel question
in §5.

The sequencing argument: stage 2's hard part is the same problem the Meteora adapter hits this week, and it
is strictly easier to solve first for one wallet than first for a NAV function.

## 9. Open decisions for Sohil

1. ~~**Position size and the rent allowance together.**~~ **Decided 2026-12-27:** allow the higher rent
   (`LP_MAX_UNREFUNDED_RENT_SOL` 0.12 plus a 15 %/25 % lever), `LP_LOCAL_WALLET_CAP_USD` unchanged at 50.
   Reopens only if the screener shows accepted pools decaying past breakeven inside ~2 days (§6).
2. **The non-Pyth price replacement**, and separately whether that same source is ever allowed to price
   NAV. These can get different answers, and §2 argues they should.
3. **Whether a pooled, actively-managed memecoin LP vehicle is a conversation to have with counsel now**
   or after stage 1.
4. **Whether strategy-signal leakage is acceptable** (§3), or whether the pool needs randomised
   sizing/timing, with the cost that implies.

## 10. What this document is not

It is not evidence that the strategy works. As of 2026-12-27:

- Meridian publishes no backtest and no results.
- dlmm-quant's README states there is "no profitability model or validated backtest in this release", and
  its one quantitative claim was tuned on the buckets later cited as its evidence.
- `findings/research/lp-backtest/family6_dynfee.py` swept 168 dynamic-fee variants and **1 passed** the
  pre-registered rule — below the ~4 expected from chance at a 95 % one-sided interval. A clean null.
- The forward screener (`findings/research/lp-screener/`) has hours of data, not weeks.

Building custody-grade infrastructure around an unvalidated edge is the main risk this plan carries, and
stage 0 is how that gets answered before stages 1 and 2 cost anything.
