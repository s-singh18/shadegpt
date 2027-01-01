# shade_pool: confidential swaps against our own pool (Arcium)

Users, and their agents acting as capped delegates, keep **encrypted balances** in a ledger account, one per owner per pool. A swap debits one encrypted balance and credits the other at the pool's price, and no token moves. Once per epoch, `settle_epoch` reveals one net amount per asset. Only that net crosses between the pool's token accounts.

This was promoted from `spikes/arcium_ledger` ([docs/arcium-spike.md](../../docs/arcium-spike.md)).

**Status (2026-12-28):**
- M2 is built, the pre-devnet audit fixes are in, and **M3 is done**: the round trip ran on devnet.
- 30 Rust unit tests pass on both builds, and the localnet suite passes 12 tests, with 1 pending (the devnet-only LP exit), on a fresh localnet (2026-12-24, after the circuit fixes).
- **Deployed to devnet 2026-12-24** as `FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo`, MXE on cluster offset 456, circuits pinned to the `shade-pool-circuits-v1` prerelease (§ Real clusters). The suite passes there: **12 passing, 2 pending, 0 failing**, about 4 minutes.
- **Devnet runs v2 since 2026-12-25** (upgraded in place, circuits in the `shade-pool-circuits-v2` prerelease). The v2 suite passes there: **13 passing, 2 pending** (2026-12-26). The bullet above is the v1 record.
- **Devnet also runs the curve pools since 2026-12-29** (upgraded in place to 1,102,504 bytes, 0.571 SOL more rent; circuits in the `shade-pool-circuits-v4` prerelease; comp defs `swap_amm_v4` and `provide_amm_v4` registered with `scripts/devnet-comp-defs.ts`, which skips any already registered). The oracle pool's layout is unchanged and it still loads. A SOL/USDC test pool at 0.3% is `6gKWfsNpkgE6XcszCL512J3qy1jYxDrU1p9tADLZwMXM`, created by `scripts/devnet-curve-pool.ts <baseLamports> <quoteUnits> [feeBps] [lockSecs]`, which wraps SOL, creates the pool and runs its first settle.
- **Devnet has the hub and perps program since 2026-12-31** (upgraded in place from `6db2a29` to 2,070,984 bytes, SHA-256 `e6efcb78…44d5d`; 2.479 SOL in all: 2.465 for the upgrade, 0.002 for the hub and its SOL and USDC custody, 0.012 for ten comp defs). Circuits are in the `shade-pool-circuits-v5` prerelease, and `settle_epoch_v3` in `shade-pool-circuits-v3`. No pool has moved to the hub and no pool has perps yet.
- **M4 ran on devnet, 2026-12-26 to 12-28:** the app pool `pool_v2` (wSOL / Circle devnet USDC) was created and seeded from `/pool`; private swaps, provides, settles, "Move to private" and unshield all went through from Phantom, with prices posted by the app's poster key; and the agent, as ledger delegate, made a live swap that its keeper settled. What's left is in [ROADMAP.md](../../ROADMAP.md) under Next up.
- **v2 (2026-12-25): users provide liquidity** (§ Reserve shares). 41 Rust unit tests pass on both builds, and the localnet suite passes **13, with 2 pending** (the persist-only end-of-run cleanups) on a fresh localnet, about 4 minutes. `provide_v2`'s callback takes 26,231 CU and fits in one transaction. Now on devnet (above). Vault funds reach a ledger through `shieldFromVaultIxs`, composed client-side.

The price now comes from Pyth on chain. `set_price` survives only under the `localnet` feature, so no deployed build can be priced by a trusted human.

It's a separate Anchor and Arcium workspace (Anchor 1.2.2, Arcium 0.20.0-rc.4), not part of `solana/`, which stays on Anchor 1.0.2 for `shade_vault`. It sits outside the pnpm workspace.

## What is public and what is hidden

| Public on chain | Hidden |
|---|---|
| Which wallet owns which ledger | Each user's balances: custody and reserve shares |
| Deposit and withdraw amounts | Each swap's size and direction |
| *When* a ledger was touched (one write per order) | Each liquidity move's size and direction (custody ↔ reserve) |
| Each epoch's net flow, and the pool's custody and reserve balances | Which users' orders made up an epoch's net |
| Each epoch's net share change, `total_shares`, the protocol's own shares, and the share value | Each user's share of the reserve |
| That a wallet sent or claimed a private transfer, and when | Its amount, and who it was between (§ Private transfers) |

**A lone order is visible.** Epochs settle on a 1-minute timer with no minimum order count (the user's decision, 2026-12-23). If an epoch holds a single order, its net flow *is* that order. `min_orders` is a pool parameter (0 by default), so it can be raised later.

**Aggregate volume is roughly inferable** (noted 2026-12-25, true since M1). The reserve's value per share rises by about `fee_bps × gross volume` each epoch, on top of price moves and traders' results, so an observer who tracks share value against the oracle can estimate an epoch's total traded volume. Not who traded or which way. The app therefore shows share value and APR, and shows volume as "hidden" rather than publishing an estimate.

## Design

**Token accounts.** Each pool (seeds `["pool_v2", base_mint, quote_mint]`) owns four PDA token accounts:

| Account | Holds | Moved by |
|---|---|---|
| `custody_{base,quote}` | Users' shielded balances, 1:1 | `deposit` (in), `withdraw` and `exit_withdraw` (out), `settle_epoch` (net) |
| `reserve_{base,quote}` | The pool's liquidity, which the swap fee accrues to: the protocol LP's and users' shares | `seed_liquidity`/`remove_liquidity` (`lp_authority` only), `settle_epoch` (net), `exit_withdraw`/`exit_redeem` (exit mode) |

Because the two are separate, the protocol LP can never reach users' custody, and anyone can audit the pool's inventory from token balances alone.

**Circuits** (`encrypted-ixs/src/lib.rs`, v2 since 2026-12-25). A balance is `{quote, base, shares}`. Every change re-commits SHA3-256(quote ‖ base ‖ shares ‖ salt), 40 bytes, and returns two encrypted openings: one for the owner's x25519 key, and one for the agent's (the owner's again when no delegate is set). Every circuit carries a `_v2` suffix: Arcium pins a comp def by its circuit's hash, so changed circuits need new names (and get fresh comp-def PDAs).

| Circuit | Reveals |
|---|---|
| `deposit_v2` | The commitment |
| `swap_v2` | The commitment only. A refused order (short balance, over the delegate's cap, or one that would overdraw the reserve) shows up only in the openings |
| `provide_v2` | The commitment only, like a swap. Moves custody into the reserve for shares, or burns shares for custody |
| `settle_epoch_v2` | The net per asset, and the net change in shares |
| `withdraw_v2` | The commitment and one ok bit |

**Reserve shares (v2, 2026-12-25).** Anyone with a private balance can move part of their custody into the reserve and earn the fee: single-sided NAV shares, JLP-style. The user's decision on 2026-12-25 was devnet now, mainnet only after legal review.
- **Pricing.** A share is worth `reserve_value / total_shares`, where `reserve_value = reserve_quote + reserve_base · price / base_scale` (the oracle mid), computed by the program from public data. The circuit divides only by public numbers. Adding: `minted = value · total_shares / reserve_value`, rounded down. Removing: `value = shares · reserve_value / total_shares`, rounded down, paid as the asset the user picks. **Base is valued at the bid going in and the ask coming out**, so the reserve is never a free mid-price swap.
- **Netting.** Liquidity moves feed the same encrypted `quote_in/base_in/quote_out/base_out` totals as swaps, so a provide hides inside swap flow and settle still moves one net per asset. Two more encrypted totals, `shares_minted/burned`, settle to a public net that updates `total_shares`. `total_shares` and `reserve_value` both change only at settle (or when the protocol LP moves), so everyone joining in one epoch gets the same price per share.
- **Refused, never reduced:** a short balance or short shares, the delegate's caps (on the asset that moves), dust (nothing minted or paid), the reserve's solvency check, or u64 overflow.
- **Shares are never tradable.** Swaps spend only `quote` and `base`. Unshielding waits for the epoch of the owner's last swap **or** liquidity move to settle.
- **Protocol LP.** `seed_liquidity` and `remove_liquidity` mint and burn `protocol_shares` at the same NAV, publicly. The first seed mints one share per quote unit (share value 1.0). The LP can take out only what its shares are worth (`NotEnoughShares`), so it can no longer sweep the whole reserve.
- **Delegate.** `set_delegate` gained `can_provide`, off unless the owner turns it on. The agent doesn't provide yet: automated liquidity needs its own guardrails first.
- **History.** `share_value_e9` is recorded at most once an hour into a 32-point ring on the pool account, so the app shows a share-value chart and a 7-day and 24-hour APR without an indexer.
- **Concentrated liquidity doesn't fit as it is**: a range position prices off a curve, and a curve leaks the hidden flow (below). The private analogue is an **oracle-range position**, liquidity that's active only while Pyth is inside a range. That's a future item.

**Pricing.** A buy pays the ask, a sell receives the bid, and both roundings favour the pool:

```
ask = price · (1 + fee_bps + conf_term + skew)    (rounded up)
bid = price · (1 − fee_bps − conf_term + skew)    (rounded down)

conf_term = k_conf_bps · conf_bps / 10_000        the oracle's own uncertainty, priced
skew      = k_skew_bps · (target_base_bps − base_frac_bps) / 10_000
base_frac_bps = value(reserve_base) / (value(reserve_base) + reserve_quote)
```

The fee and the confidence term **widen** the quote symmetrically. The skew **shifts both sides together**, moving the mid toward whichever asset the reserve is short of, so buying the scarce asset costs more and selling it to the pool pays more. That is the rebalancing incentive an AMM curve would have given, obtained from the pool's **public** reserves and the public oracle price, so it tells an observer nothing they could not already compute. If the total spread would exceed `max_spread_bps` the pool **refuses to quote** rather than filling at an absurd price.

**Why not an AMM curve** (re-examined 2026-12-23, decision unchanged). A curve prices each order off the reserves as they stand when that order fills, so a fill becomes a measurement of the hidden flow ahead of it: probe at the start and end of an epoch, and the batch's aggregate size leaks — exactly what batching exists to hide. It would also let the keeper set prices by choosing the queue order, and would need division by an encrypted reserve inside MPC, far costlier than the current divide by a public constant. A flat oracle price leaks nothing through the fill, because everyone in the epoch gets the same number.

**The oracle.** `refresh_price` is **permissionless** and reads a Pyth `PriceUpdateV2` account owned by the receiver program `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` (the same id on devnet and mainnet). The pool pins the **feed id**, not an account address, because Pyth's pull updates live at addresses third-party keepers own and recycle; any fresh, fully verified update on the pinned feed is acceptable. Five checks stand in front of every price: the owning program, the feed id, `verification_level == Full`, staleness, and the confidence and spread ceilings. Because the feed id is what is pinned, no keeper — ours included — sits in the trust path.

**Staleness is measured on Pyth's `publish_time`, never on `posted_slot`** (fixed 2026-12-23). The receiver accepts any validly signed update, however old, so anyone can fetch a historical update from Hermes and post it into a fresh account: its `posted_slot` is brand new while its price is an hour old. Checking the slot would let a caller choose a past price, swap against it, then refresh to the real one. So:
- `refresh_price` refuses an update older than `max_price_age_secs` by `publish_time`, measured against the cluster's `unix_timestamp`. This is the check Pyth's own `get_price_no_older_than` makes.
- `refresh_price` refuses an update older than the price the pool already holds (`PriceRegressed`). Without this, a caller could flip between any two prices inside the window.
- `swap` measures age from the stored price's `publish_time`, not from when it was refreshed, so the limit is `max_price_age_secs` and not twice it.

All of it is in pure functions (`price_is_fresh`, `Pool::accept_oracle`, `Pool::require_fresh_price`) that take the clock as an argument, so each refusal has a unit test and doesn't wait on devnet. The localnet suite also shows `StalePrice` on chain: the fixture's `publish_time` is fixed in the past, so a pool with a 60 s limit refuses it.

**The agent's side of the seam** (CLAUDE.md rule 5): `packages/shared/src/pythPull.ts` decodes and checks a `PriceUpdateV2` with the same arithmetic as the program, and is golden-tested against the same bytes. `agent/src/adapters/priceSource.ts` has `PythPullPriceSource`, which picks the freshest update among known accounts that `refresh_price` would accept, and `MockPriceSource`. M4's keeper and executor will consume them.

The `pyth-solana-receiver-sdk` is **not** used: it declares `anchor-lang` with default features, which re-enables the `solana-v3` cohort and collides with this workspace's `solana-v4`, and a transitive dependency cannot override that. The 134-byte `PriceUpdateV2` layout is therefore hand-decoded and golden-tested against bytes captured from a live devnet account, the same approach as `packages/shared/src/vault.ts`'s hand-written `Vault` decoder.

## The hub: one balance for every pool (v5)

Built and passing on localnet 2026-12-30; on devnet since 2026-12-31, with no pool moved yet. Before it, every pool kept its own custody and its own ledger per user, so money shielded for one pool couldn't trade in another. The hub holds everyone's shielded tokens once per mint. A pool keeps only its reserve. The code is `programs/shade_pool/src/hub.rs`; the client is `packages/shared/src/shadeHub.ts`, and `privateAccount.ts` gives the app and the agent one view of either kind.

| Account | Seeds | Holds |
|---|---|---|
| `Hub` | `["hub"]` | A singleton, the authority of every hub custody account, and the record of whether the cluster is answering |
| Hub custody | `["hub_custody", mint]` | Every owner's shielded tokens of one mint |
| `Holder` | `["holder", owner]` | The owner's key, the delegate and its limits, and the one request in flight |
| `Balance` | `["balance", mint, owner]` | The encrypted amount, two openings (owner, agent) and the commitment |
| `LpPosition` | `["lp", pool, owner]` | The encrypted shares of one pool |

- **What stays true.** Once every open epoch has settled, hub custody of a mint equals what the balances of that mint add up to, plus what can be claimed, plus perps payouts not collected yet. A pool's tokens cross between the hub and its reserve only at its settle, as one net.
- **One unsettled pool at a time.** Until a pool settles, a balance records how much of it is still in that pool's reserve (`owed_in`) and how much it has spent that is still in the hub (`owed_out`). While it does, it can trade again in the same pool but not in another, and can't be withdrawn. This is what lets exit mode work out from one opening which account holds what, and keeps one pool's trouble away from the others. The wait is an epoch, about a minute.
- **Newly public:** which pool an owner's order went to (it always was), and which pool each balance is waiting on.
- **The delegate** has limits for the whole hub: at most 4 mints with a cap each (a mint not listed is zero) and at most 4 pools. Pools are listed because anyone can create a curve pool at any price, so an agent free to choose could be made to sell into a worthless one.
- **Moving a pool.** `migrate_pool_to_hub` (the pool's `lp_authority`) needs the pool idle, without perps, and with no user's shares in the reserve. It sets a flag in `price_source` (`0x80`), so `Pool`'s layout is unchanged, and raises the pool's exit periods to at least a day (**Exit periods** below). The old ledgers can then only withdraw, from the old custody accounts, and the app shows them as an older balance. The app and the agent read the flag, so each pool switches by itself when it moves. New pools start on the hub. The pool's LP moves it from the pool's page in the app ("Move to the hub") or with `scripts/devnet-hub.ts move <pool>`. Both refuse while the hub's circuits aren't registered: the program would allow it, and nobody could trade there until they were. `scripts/devnet-hub.ts status` lists every pool and what stands in its way.
- **Undeliverable withdrawals.** If the destination account is gone when the result lands, the tokens become `claimable` and `claim` pays them out.

**Circuits.** `deposit_v5`, `withdraw_v5`, `swap_v5`, `provide_v5`, `swap_amm_v5`, `provide_amm_v5`. Settle is unchanged (`settle_epoch_v2`). Values are packed (`Pack<T>`, 214 bits to a ciphertext), so an order over two balances still fits one callback transaction. The agent's view carries no salt, so it can read a balance but can't open the commitment.

Weights: deposit 890 M ACU, withdraw 933 M, swap 1,725 M, provide 6,361 M, provide_amm 6,452 M, swap_amm 14,417 M (its `.arcis` is 32.4 MB). Each step takes 3 to 6 s on localnet, and callbacks about 410k–440k CU, most of it the signature check.

**When a computation fails.** The cluster signs failures too, and the program now checks that signature (`hub::answer`, Falcon-512).
- A request is released with nothing changed (`RequestFailed`). A failed deposit becomes `claimable`. The app tells this apart from success by whether the commitments moved.
- A failed settle can be sent again (`SettleFailed`).
- Only failed settles that span the whole stall window count toward exit mode, because no user chooses a settle's inputs. Failures of users' own requests never count, so nobody can push the hub into exit mode.

**Exit modes.**

| | Entered when | What owners do |
|---|---|---|
| One pool | That pool stalls (`enter_exit_mode`), or the hub has exited (`exit_pool`) | `clear_exited_request` for an order that will never land, `exit_settle_balance` for a balance waiting on it (after which it trades in every other pool), `exit_redeem_position` for shares |
| The whole hub | Nothing has succeeded anywhere for `HUB_STALL_SLOTS` (about a day), shown by a waiting request or a run of failed settles (`exit_hub`) | `exit_withdraw_balance`: opens the commitment and pays all of it, plus a deposit that never landed |

Both are one-way, and opening a balance makes it public. If other owners' inflow hasn't been opened yet, a pool's reserve can be short for the moment; `accept_shortfall` takes what is there instead of waiting.

**Limits.** Perps can only be turned on for a pool on the hub, so an older pool moves first. `HUB_STALL_SLOTS` is a constant because `init_hub` is open to anyone. The upgrade should happen while pools are idle, with `init_hub` sent right after.

## Private transfers (v6)

Built and passing on localnet 2026-12-31. **On devnet since 2027-01-01:** upgraded in place from `0e94a96` to 2,248,768 bytes, circuits in the `shade-pool-circuits-v6` prerelease, both comp defs registered (0.471 SOL in all). First transfer there 2027-01-01, in the app: 0.01 SOL sent and claimed between two wallets in about 6 s each, both balances exact, and a replayed claim refused (`NoteSpent`). One hub balance pays another without the chain showing the amount or the recipient. The program is `programs/shade_pool/src/notes.rs`, the client `packages/shared/src/shadeNotes.ts`, and the app's form is on `/swap`.

1. **Send** (`hub_send`, circuit `send_v6`). Debits the sender's balance and writes a sealed **note**: amount, recipient, secret. A memo beside it, encrypted to the recipient's key, is how they find it.
2. **Find.** The recipient's browser reads every note and tries each memo with its own key. One counts only if it matches the commitment the cluster wrote, so a sender can't announce more than they sent.
3. **Claim** (`hub_claim_note`, circuit `claim_v6`). Names eight notes and, sealed, which one is theirs. The circuit credits it and says only whether the claim was good.

| Account | Seeds | Holds |
|---|---|---|
| `Note` | `["note", mint, id]` | The sealed note, its commitment, the memo, who sent it and when. Never changed or closed once it lands |
| `Spent` | `["spent", mint, owner, tag]` | One per claim. `tag` is SHA3(id ‖ secret) of the claimed note, so each counts once |

| Public | Hidden |
|---|---|
| Who sent something, in which mint, when | The amount, the recipient, and whether the balance covered it |
| Who claimed, when, and the eight notes named | Which of them, so from whom and how much |

**What it doesn't hide**
- **The group is only as good as its size.** With fewer than eight notes of a mint the group repeats, and alone it hides nothing. The app shows the real size before a claim. Notes sent by the claimant don't count, because an observer rules them out.
- Shielding, sending and unshielding the same amount close together can link two people.
- The sender can tell when their note was claimed: they know its secret.
- **Clients have to be careful too.** Reading one recipient's `Holder`, or one note, tells the RPC which it is, so the app reads them all. A claim that is tried again must name the same group: two groups would share only the real note.

**Rules**
- A send touches none of the recipient's accounts. Whoever could write there could hold up their one request in flight.
- Sending needs a settled balance, like a withdrawal, so the hub holds every note's tokens. Claiming doesn't, like a deposit.
- Only owners send and claim. An agent can do neither.
- A send the balance doesn't cover still leaves a note, worth zero. Only the sender learns it was refused.
- There is no refund and no expiry: only the recipient can ever claim a note. If its computation failed it never landed, and the sender takes the rent back (`close_unlanded_note`).
- **Hub custody** now also holds landed notes that nobody has claimed.
- **Exit mode:** once the hub is in it, `exit_note` pays the recipient from the opening. That shows which note it was.
- **Sealed requests name the wallet that signs.** See the next section for why.

**Off unless built in.** `hub_send` answers `TransfersDisabled` without the Cargo feature `transfers`. Devnet and localnet builds pass it; a mainnet build must not until counsel has reviewed this ([docs/private-transfers.md](../../docs/private-transfers.md)). Claims and `exit_note` always work, so the switch can't trap anyone's money.

Weights: send 1,446 M ACU, claim 1,953 M. On localnet each takes 3 to 4 s. A claim's transaction is up to 1,163 of 1,232 bytes, so it goes without rent claims. Queuing one takes up to 185,000 CU, close to the default limit, so the client raises it.

### Known issue: a copied v5 order runs under another wallet

Found 2026-12-31, confirmed on localnet with `swap_v5`. **Not fixed.** `init_holder` accepts any x25519 key, and a v5 order is tied only to that key. So anyone can register a trader's public key as their own, send the trader's sealed order again from their own balance, and see what it did: their opening is sealed to the trader's key, but public withdrawals show how much is left. A copied order of 13 USDC took exactly 13 from the copier. Nobody's funds are at risk, but the order's size and direction are.

From the code, the other sealed orders (curve swaps, liquidity, perps, and the older per-pool ledgers) are tied to the key in the same way; only `swap_v5` was tested. The fix is what v6 does: seal the signer's wallet inside the order and check it in the circuit. That means new circuits for every order. Do it before mainnet.

## Perps (v5)

Leveraged SOL, BTC and ETH positions, margined in USDC and isolated, against an oracle pool's own reserve. **On the hub since 2026-12-30: margin comes from the same private balance as every other pool. Localnet only; not on devnet.** The spec is `packages/shared/src/perps.ts`, the program side `programs/shade_pool/src/perps.rs`, the suite `tests/shade_pool_perps.ts`.

**The LPs are the other side of every trade.** Once `init_perps` runs (the pool's `lp_authority`, once, for good), shares are worth the reserve *less what traders are owed*: traders' profits come out of it, their losses and fees go in. The Provide page says so above the Add form (`app/components/pool/LpRisk.tsx`). If users already hold shares, orders are refused for a day (`START_NOTICE_SECS`) and nothing is held back from them, so they can leave first; `PerpBook::starts_at` is public. The limits open at the first settle after that.

| Position | Backed by | Profit |
|---|---|---|
| SOL long | SOL in the reserve, 1:1 with the size | Paid in SOL, no cap |
| Everything else | USDC in the reserve | Paid in USDC, capped at 100% of the opening value |

| Hidden | Public |
|---|---|
| What an order does (open, close, add), its market, side, size, collateral, and whether it was refused | That an account sent a perps order, and when |
| Every position | That a position account exists, and that it was checked or liquidated |
| | Each market's total longs and shorts, at every settle |

- **A lone trader shows.** If one account trades in an epoch, the change in totals is its order.
- **The keeper can read every position**: each one is also sealed to its key. `set_keeper` names a new one, which waits a day (`KEEPER_DELAY_SECS`) before anyone can `apply_keeper`. A new keeper can read an older position after the next order or check on it.
- **Exit mode** makes a position public when its owner opens it.

**Accounts.** `PerpBook` (`["perp_book", pool]`): the encrypted totals, parameters, prices, borrow indexes, limits, keeper. `PerpLedger` (`["perp", pool, owner, slot]`): one position, up to three per owner and pool. `Pool` and `Ledger` keep their layout, so existing pools load unchanged. `swap`, `provide`, `settle_epoch`, `seed_liquidity`, `remove_liquidity`, `enter_exit_mode`, `exit_withdraw` and `exit_redeem` now also take the book's address, last. It is a PDA, so it can't be left out, and it is an empty account on a pool without perps. A client that already passes it works with the older program too, which ignores the extra account.

**Payouts that wait in the position.** An order normally writes the owner's two balances. Two things can't:
- **A liquidation**, because otherwise an owner could block it by keeping a request in flight, or a balance unsettled in a curve pool of their own.
- **A close while a balance is settling in another pool.** The balance is that pool's until it settles. Opening and adding collateral are refused meanwhile, about a minute. Someone watching can tell that an order sent then was a close, if it went through.

What they pay stays in the position's account, marked as a payout (size 0, long), so an order that was already queued can't open over it. After the pool's epoch settles, `collect` moves it into the balances. The keeper does that by itself and the owner can too; nobody can send it anywhere else. Until then that slot takes no orders. That a payout is waiting is public, its amount isn't.

**Circuits.** `perp_v5`, `liquidate_v5`, `collect_v5`, and `settle_epoch_v3`, which didn't change. Weights: order 2,829 M ACU, liquidation 1,618 M, collect 1,370 M.

**Safety controls**, all signed by the pool's `lp_authority`:
- **Pause** (`set_perps_paused`) refuses new positions, at once. Closing, adding collateral and liquidation carry on. An order is sealed, so the program can't tell which ones open: it gives the circuit a cap of 0 for every market instead. An open sent while paused therefore comes back refused, with nothing charged.
- **New settings** (`set_perp_params`) are announced on chain and wait a day (`PARAMS_DELAY_SECS`; 3 s on localnet). Then anyone may `apply_perp_params`, and the liquidation keeper does. The Perps and Provide pages show what is coming and when. Borrow is charged at the old rate up to the switch. The limits follow at once between epochs, otherwise at the next settle. The wait covers changes that hurt an open position, such as a higher maintenance margin, so its owner can close first.
- **What can't change:** the price feeds, and the 100% profit cap that the locked USDC relies on (`FixedParam`). A market cap of 0 closes that market to new positions.
- **A limit on positions.** Every position is worth at least `min_value` when it opens (checked in the circuit), and the caps of all markets together may be at most 100 times that (`MAX_SIDE_POSITIONS`). So at most 100 positions can face the same way. On devnet settings: $30 at least, $1,000 a side in each market.
- **Pinned feeds.** On a pool priced by Pyth, `init_perps` accepts only Pyth's BTC/USD and ETH/USD feeds (`PINNED_FEEDS`).

**Turning perps on.** `/pool/sol-usdc` → **Admin** tab → **Pool admin** → **Set up perps**, for the pool's LP wallet only (`app/components/pool/PerpsSetup.tsx`, checks in `app/lib/perps/setup.ts`). It asks for the keeper's two public keys, which the agent prints at boot with `PERP_KEEPER=1`, the smallest position and each market's cap. It can't be undone, and afterwards the pool settles only with the perps circuits, so the form refuses until those are registered and an epoch has just settled. It warns when the pool is too small for one position, when other LPs get their day's notice, and when the exit periods will be raised.

**Exit periods.** A pool's `stall_slots` and `lp_exit_delay_slots` are at least 216,000 slots, about a day (`MIN_STALL_SLOTS`; 20 slots on localnet). `init_pool` and `init_amm_pool` refuse less. A pool created before that rule is raised to it by `migrate_pool_to_hub`, which never shortens them. Exit mode is one-way and freezes open positions, so a short outage must not be enough for it, and the second period is how long owners have to claim positions before LPs may take what is left. The cost: if the cluster really is gone, everyone in the pool, not only traders, waits a day to get out, and positions can't be closed or liquidated meanwhile.

**Compute units.** Queuing an order or a liquidation takes about 160,000 to 185,000, close to the 200,000 an instruction gets by default, and the exact figure varies with the accounts' addresses. One order on localnet went over. Send `perpComputeLimitIx()` first in any transaction that queues a perps computation, as the app and the agent do.

**Measured on localnet, 2026-12-30** (`perps-measurements.json`):

| Step | Callback, bytes | Callback, CU | From sending to landed |
|---|---|---|---|
| Order (open, close or add) | 3,682 | 436,000 to 471,000 | 3.1 to 3.6 s |
| Liquidation | 3,039 | 424,000 to 443,000 | 3.2 to 3.6 s |
| Collect | 2,671 | 409,000 to 429,000 | 3.1 to 3.2 s |
| Settle | 2,605 | 433,000 to 445,000 | 2.7 to 3.2 s |

Orders sent together queue behind each other: of eight at once, the last landed after 22 s. The keeper service closed eight positions 23 s after the price moved, and paid them out 6.6 s after the settle.

**Return each pair of balances as arrays, not as a struct.** Arcium's callback macro counts a struct holding several encrypted values as one, so the program cuts the result short and refuses it as badly signed. The test `results_are_the_size_the_program_reads` catches that without a localnet.

**Transaction size.** An order takes 1,099 to 1,131 of the 1,232 bytes a transaction may have, and 1,207 with a new slot's account and one rent claim. Three price refreshes don't fit beside it, so the app's server copies the prices into the pool right after posting them (`app/lib/server/perpPrices.ts`).

**What keeps the pool able to pay.** Orders in one epoch can't see each other, so each settle fixes, from the revealed totals, the most opens may lock (`open_cap_quote`) and what swaps and withdrawals must leave (`hold_quote`, `hold_base`). The swap and provide circuits are unchanged: they are told only the part of the reserve they may use. `settle_epoch` is refused on a pool with perps; `settle_perp_epoch` replaces it.

**Liquidation.** `liquidate` rechecks at the oracle mid inside the circuit, and a healthy position is left as it was.
- It is queued with priority 1 and everything else with 0, both fixed, so it goes ahead and can't be outbid.
- **Nothing the owner does can hold it up.** It never touches their balances or their one request in flight, and it doesn't hold those up either: what is left goes to the position's account.
- **It accepts a price with up to 4 times the confidence interval that trades do** (`LIQ_CONF_X`), since a volatile market is when positions must still close. `refresh_perp_price` therefore stores wide prices, and takes market 0 too, for liquidations only.
- The keeper may check at any time. Anyone else may too, once per `liq_cooldown_slots` for each position, since a check holds up the epoch's settle until it lands.

**The liquidation keeper** (`agent/src/adapters/perpKeeper.ts`) runs in the agent's enclave with `CHAIN=solana MARKET=shadepool PERP_KEEPER=1`; it sends only with `EXECUTION_ENABLED=1`. The book must name its two public keys, which the agent prints at boot. Every 1.5 s it prices each position at the freshest of Hermes and the chain, posts new prices if the chain's don't show the same positions under water, and queues up to four liquidations, the largest position first. It holds back the epoch's settle meanwhile, because closing an epoch would stop traders adding collateral. After the settle it collects what liquidations left, up to four a tick and one per owner at a time, also once the pool is in exit mode. It can waste fees or fail to act; it can't take funds or close a healthy position. `PoolKeeper` (`POOL_KEEPER=1`) settles perps pools with `settle_perp_epoch`.

**Is it fast enough?** `scripts/perps-sim.ts` replays every minute of SOL, BTC and ETH since September 2020 and the worst days by the second ([results](perps-sim.json)). It takes about 20 s once the data is downloaded.
- **The reserve always covered what it owed.** A late liquidation can't change that: each position's largest profit is locked when it opens, and a payout is never below zero. What the LPs lose is money they should have won, when a trader's loss passes their collateral.
- **The maintenance margin is all the time a liquidation has**, and leverage doesn't change it. On the worst days SOL moved 21% within 5 seconds, ETH 10% and BTC 8%. So the devnet margins are now 10% for SOL and ETH and 7.5% for BTC, up from 5%: a 3x SOL long is liquidated 26% below its entry instead of 30%.
- **The queue is the limit.** In the table, everyone is on the same side, liquidatable at the same price, at the worst moment since 2020. It shows the loss left uncovered, as a share of those positions' value, at 3 s per liquidation, which is what the keeper took on localnet (8 in 27.5 s, counted from the price moving):

| Positions at once | 1 | 10 | 50 | 100 | 500 |
|---|---|---|---|---|---|
| SOL, 5% margin (before) | 3.2% | 3.2% | 5.8% | 7.3% | 14.5% |
| **SOL, 10%** | 0.0% | 0.6% | 1.5% | 3.5% | 10.0% |
| **BTC, 7.5%** | 0.0% | 0.0% | 0.3% | 0.7% | 4.8% |
| **ETH, 10%** | 0.0% | 0.0% | 0.3% | 0.9% | 11.2% |

- **Closing the largest first cuts the loss by more than half** against first come, first served, for 500 positions of unequal size.
- **LPs do badly in a strong rally whatever the keeper does.** With the pool filled to its limit by SOL, BTC and ETH longs all year, their shares ended 2021 at 4% of what simply holding the reserve would have been worth, and 2023 at 24%. In the other four years they ended between 6% behind and 30% ahead. The Provide page has to say this.
- **Not modelled:** Pyth differing from Binance, a confidence too wide to liquidate on, a halted cluster, or devnet's slower one (at 5 s each, 50 SOL positions leave 3.1%).

**Exit mode.** Prices and borrow freeze, and every price must be recent, or whoever enters could pick an old one to be paid at. After twice `stall_slots` that is waived, so a dead oracle can't trap everyone's money. A stalled liquidation is enough to enter (`exit_pool` with its `perp_ledger`). `exit_perp` pays a position from the reserve, against its commitment. `exit_payout` pays a payout nobody collected: from the hub if its epoch settled, which also works when the whole hub has exited, else from the reserve.
- **Both of the owner's balances must be settled in this pool before the reserve pays them anything**, so that collateral still in the hub comes over first (`exit_settle_balance`). Send the two in one transaction: until the position is claimed, that collateral counts as the LPs'.
- LP redemptions leave behind what the last revealed totals say positions are owed.
- Those totals miss the epoch that never settled, so they can keep too much: a position closed or paid in it is still listed. After a second `lp_exit_delay_slots`, everything left belongs to the shares. **Owners must claim positions before then.**
- **A position opened in the unsettled epoch has nothing kept for it**, so its owner should claim within the first window.

**Before mainnet:** liquidations still run one at a time. The limit of 100 positions a side keeps the queue to the table's 100 column, but it also ties the pool's size to its smallest position ($1M of caps means $10,000 at least), so a large pool needs several checks in one computation; while liquidations queue, everyone else's orders wait behind them, including adding collateral; settings can only be changed by script once perps are on (the app has a pause button, but no form for the rest); a price may be up to `max_price_age_secs` old (300 s at most), which a fast trader can use; and a 3-node cluster's callback would not fit.

### Oracle landscape on Solana devnet, measured 2026-12-23

Worth recording, because it is re-researched every few months and the docs are misleading:

| Oracle | State on devnet |
|---|---|
| **Pyth pull** (receiver `rec5EKM…`) | **Live and free.** 741,043 `PriceUpdateV2` accounts; 65,035 on SOL/USD (`ef0d8b6fda2ceba4…`). Three are *stable addresses rewritten in place* every ~2 s with zero churn over a 60 s window, at 3–4 bps confidence. Reading costs nothing: a Pyth API key is needed only to **post** an update, never to read one. |
| **Pyth sponsored PDAs** | **Gone.** Zero accounts under the push oracle `pythWSnsw…`, consistent with the 2026-11-15 Solana push-feed deprecation. |
| **Chainlink** | **Dead, and dangerously so.** Both programs are deployed and 708 feed accounts exist. The official SOL/USD transmissions account `CLMX73pBcseoyX8VukQCBv9vX4KjFo3NcyDCcJoSr2wz` decodes cleanly — `"SOL / USD"`, 8 decimals, $162.2481 — but its newest record is **2022-10-27, 1518 days stale**, and `latest_round_id`/`live_cursor` do not move. Its directory entry is marked `docs.hidden: true`. It reads fine and returns a confident wrong number, which is why staleness checking is not optional. |
| **Switchboard** | **Shut down 2026-09-25**, all chains. Its tutorials are still online and are a trap. |
| **RedStone** | **Mainnet only.** Its `solanaMultiFeed` Anchor.toml declares `localnet` and `mainnet` but no devnet, and neither id resolves on devnet. Its connector also pins solana-cli 2.1.4, i.e. pre-SBPF-v3. |

**Settle** is permissionless. It needs all four of the following:
- the epoch is at least `epoch_slots` old
- it holds at least max(`min_orders`, 1) orders
- every queued swap has landed
- no other settle is in flight

Swaps are refused while a settle is in flight, so a swap can't be lost when settle resets the accumulator. **Closing an epoch:** a stream of swaps can keep one always in flight, whether honest traffic or a griefer's zero-amount orders. If `settle_epoch` finds the epoch due but swaps still pending, it sets `closing` and returns without queuing. New swaps are then refused, the in-flight ones land, and the next `settle_epoch` call queues the settle. The epoch's timer still starts at the previous settle, so this doesn't shorten anyone's batch. The callback transfers each revealed net between custody and reserve. In the swap circuit, a solvency check (the epoch's outflow can't exceed reserve plus inflow) guarantees the reserve can always pay. `remove_liquidity` needs an empty epoch, so the reserve can't shrink under queued orders.

**Withdrawals** go only to a token account the owner holds. They are refused until the epoch of the owner's last swap has settled, because until then custody may not hold what the swap credited.

**Delegate.** `set_delegate(delegate, delegate_x25519, max_in_quote, max_in_base, max_trades_per_day)` is owner-only. The delegate can only queue swaps on the owner's ledger:
- Its per-trade caps are checked inside the circuit, because the amount is encrypted.
- Its daily count is checked on chain.
- It can't withdraw.

**Escape hatch** (memory `arcium-cluster-exit-decision`):
- **Entering exit mode.** If a ledger request or a settle waits `stall_slots` with no callback, anyone can call `enter_exit_mode`. It's one-way.
- **Exiting.** Owners call `exit_withdraw(quote, base, salt)` with their last opening. They're paid from custody first, then from the reserve: an unsettled epoch may have credited users with tokens still in the reserve.
- **Stale callbacks.** Every callback does nothing in exit mode.
- **Liquidity.** `lp_authority` can take the reserve back only after `lp_exit_delay_slots`.

### Pre-devnet audit (2026-12-23)

An independent read of the program and circuits, checked against the code and the arcium crates. **Fixed:**
- **The oracle could be rolled back to any past price**: staleness was measured on `posted_slot`. See *The oracle* above.
- **Settlement could be starved forever** by keeping one swap in flight. Fixed by epoch closing (see *Settle*).
- **Parameters that let the pool halt itself.** Under one-sided flow, `|skew|` could push the spread past `max_spread_bps`. Every swap was then refused, including the ones that would rebalance the reserve, and so was `refresh_price`. `init_pool` now requires fee + `k_conf·max_conf` + the worst-case skew ≤ `max_spread_bps`, which rejects the bad parameters up front instead of clamping trades.
- **No floor on the LP's exit delay.** `lp_exit_delay_slots ≥ stall_slots` is now required, so the LP can't drain the reserve the moment exit mode starts.
- **The Pyth account's type was not checked.** The receiver owns other account types too. The 8-byte `PriceUpdateV2` discriminator is now checked, in both Rust and TypeScript.
- **Dust orders were filled for nothing** (fixed 2026-12-24, in the `swap` circuit). An order whose output rounded to 0 still succeeded. On SOL/USDC that is a sell of 1–6 lamports, since `bid` < `base_scale`: the base was debited and no quote was credited. `swap` now refuses unless `amount == 0 || out > 0`. A zero-amount order stays a valid no-op for keeper dummies.
- **Unchecked arithmetic in `swap`** (fixed 2026-12-24). The Arcis 0.20.0-rc.4 source shows two behaviours:
  - `as u64` truncates mod 2⁶⁴ (`KeepLsBits`).
  - `+` is field addition and never wraps, so a u64 sum past `u64::MAX` stays a larger value until `to_le_bytes` or a reveal truncates it.
  - Either way, a huge order could fill a wrapped amount, and a flow total past u64 would make `settle_epoch` reveal the wrong net. `swap` now keeps the output, the credited balance and all four flow totals in u128, and refuses unless each one fits in u64. It narrows only after that check.
  - `deposit` deliberately has no such refusal: its tokens are already in custody, and a balance is bounded by the mint's supply.
  - `withdraw` and `settle_epoch` subtract only after a `<=` check.
  - Both bugs have localnet regression tests. The overflow test is a buy of about 2.77e18 quote whose truncated fill would have passed the solvency check.

**Confirmed sound:**
- Callbacks run only as a top-level instruction right after Arcium's `callback_computation`, and `verify_output` checks every node's signature over the output.
- Account checks on deposit, withdraw, liquidity and exit hold.
- Token-2022 mints are rejected, because only legacy SPL is accepted.

**Open, not blocking a devnet test** (fresh mints per run, our own pool):
- **Anyone can create the canonical pool first.** The pool PDA is `["pool", base, quote]` and `init_pool` is permissionless. Whoever creates a pair first becomes `lp_authority` and chooses every parameter, including the feed id. **Decide before the app points at a real pair:** gate `init_pool` on an admin key, or add the creator to the seeds and pin the pool address in the app.
- **A stuck settle bricks swaps.** If a settle aborts or its callback reverts (for example a frozen token account: devnet USDC has a freeze authority), swaps stay refused. Any later deposit or withdraw callback also blocks `enter_exit_mode`. The same goes for a withdraw whose destination is closed before its callback lands. The fix (re-queue after `stall_slots`, or track callbacks per request kind) is a design change.
- **Latency arbitrage against the LP.** A swap fills at the price stored when it's queued, so a trader watching Hermes can trade against a lagging price. This is inherent to oracle pricing. Keep `max_price_age_secs` small: **5–15 s, not 60**.
- **Verify on devnet:**
  - Two concurrent swaps must not lose a flow update. This depends on Arcium reading `packed_account` only after the previous callback lands. The localnet suite and the spike both pass concurrent swaps, but it isn't documented.
  - Arcium must bind each callback to the accounts registered at queue time.
- **Smaller points:**
  - `price_authority` is stored but unused outside localnet.
  - Nothing checks that the feed matches the mints: SOL/USD prices SOL/USDC on the assumption that the quote is worth $1.
  - `x25519` can't be rotated.
  - `set_delegate` accepts an all-zero `delegate_x25519`.

### Known limitations (M1)

- **Not deployable:** the price comes from `set_price` (M2).
- **On the older per-pool ledgers, an aborted computation leaves its request pending.** The ledger's `pending_since`, or the pool's `swaps_pending`, then stays set until exit mode. Requests on the hub, and every settle, are released instead (see The hub).
- **Exit mode, shares (v2).** `exit_withdraw(quote, base, shares, salt)` pays the custody part at once (custody first, then the reserve) and records the shares. After `lp_exit_delay_slots`, `exit_redeem` pays them from the **reserve only**, at one value per share frozen at the first redemption (`exit_price` × the reserve then). Custody, which backs the custody claims, is never touched. Late redeemers can come up short if custody claims drew on the reserve first.
- **In exit mode, base an unsettled epoch owed the reserve stays in custody.** The test leaves 2 base there, and nobody can claim it. The reverse case is handled: users are paid from the reserve. A fix needs a design decision (for example, letting the LP sweep custody's surplus once every ledger has exited, which needs a ledger count).
- **Vault path: composed client-side.** There is no `shield` instruction in `shade_vault`: `shieldFromVaultIxs` (`packages/shared/src/shadePool.ts`) puts vault `withdraw` → the owner's token account → pool `deposit` in one owner-signed transaction (decided 2026-12-25; a CPI would have meant matching Anchor versions and `payer == ledger.owner` across programs).
- **No keeper.** Settles are called by hand or by the tests. The agent's keeper loop comes in M4.

## Toolchain

The same toolchain as the spike: Rust 1.97.1 (`rust-toolchain.toml`), Anchor 1.2.2, Arcium 0.20.0-rc.4 (CLI, crates, `@arcium-hq/client`), and Docker (Colima). Agave **4.4.2** is used for the localnet validator. It's unpacked at `~/.local/share/solana/install/releases/4.4.2/solana-release`, and the active CLI stays at 3.1.10.

```sh
export ARCIUM_NO_UPDATE_CHECK=1
# avm's anchor shim blocks on a lock while the localnet runs: put the real 1.2.2 binary first.
mkdir -p /tmp/anchor-bin && ln -sf ~/.avm/bin/anchor-1.2.2 /tmp/anchor-bin/anchor
export PATH=/tmp/anchor-bin:$HOME/.local/share/solana/install/releases/4.4.2/solana-release/bin:$PATH
```

## Build and test (localnet)

`arcium build` can't pass Cargo features, so build in two steps:

```sh
cd solana/pool
npm install
mkdir -p target/deploy && cp keys/shade_pool-keypair.json target/deploy/
arcium build --skip-program --skip-keys-sync       # circuits → build/*.arcis and build/*.hash
anchor build --ignore-keys -- --features localnet,transfers  # program (SBPF v3), IDL and types

(sleep 100000 | arcium localnet --skip-build) &    # stdin held open (see the spike README)
# once `docker ps` shows the arx-node containers:
ARCIUM_CLUSTER_OFFSET=0 ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=~/.config/solana/id.json \
  npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool.ts
```

- **Run time and reuse.** A run takes about 3 minutes, 30 s of which wait for the restarted cluster. Each run mints fresh test tokens and makes a fresh pool, so reruns usually reuse the localnet.
- **Persistent mode on localnet.** `POOL_PERSIST=1` (fixtures file `POOL_FIXTURES`, default `~/.config/solana/shade-pool-localnet-fixtures.json`) runs the devnet-style persistent path described under "Test on devnet" against the localnet, so it can be tested for free. It skips the escape hatch, which would leave the reused pool in exit mode, and runs the LP exit and the end-of-run withdrawals instead. Missing mints are recreated at their stored addresses, so a restarted localnet works with the same file.
- **Keep the Mac awake** (`caffeinate -i` in front of both commands). On 2026-12-24 idle sleep stalled one circuit fetch for 23 minutes, and a later sleep cut an escape-hatch run short. After that, the nodes aborted every computation with "Wrong MAC", 20 s each. If computations start taking 20 s or `flowSeeded` stays false, restart the localnet.
- **Restart the trusted dealer with the nodes** (`tests/cluster.ts`). It hands the nodes their shared randomness. Restarting only the nodes left them failing with "Wrong MAC" in 11 of 30 restarts; restarting all three, in 0 of 16 (2026-12-30).
- **Localnet only.** The test refuses any other cluster offset: it stops the cluster's nodes to simulate a stall.
- **Circuits.** On localnet they're uploaded on chain: the `localnet` feature registers no off-chain source. Rent is free there, so iterating needs no circuit release.
- **After a circuit change, refresh the preloaded buffer.**
  - `arcium localnet --skip-build` preloads `artifacts/<name>_raw_circuit_0.json` into the validator, and doesn't regenerate it from `build/`.
  - `uploadCircuit` skips a buffer account that "already exists with sufficient size" **without comparing contents**. A smaller new circuit would therefore run the old one. A larger one is re-uploaded over hundreds of transactions, and one timeout leaves a half-written buffer that the next run then skips.
  - So after `arcium build`, stop the localnet and run `scripts/drop-stale-circuits.py`. It deletes the copies that no longer match `build/`, and the next start writes them again. `scripts/perps-localnet.sh` does this by itself. An outdated copy that is larger than the new circuit fails setup with `InvalidComputationDefinition`.
- **Measurements** go to `pool-measurements.json`. Each MPC step takes about 2.9 s. Queue transactions use 106k–144k CU, and callbacks 23k–26k CU, settle included, even though settle now makes up to two token transfers.

Circuit weights (v2, 2026-12-25): deposit_v2 886 M ACU, swap_v2 1,295 M, provide_v2 5,492 M, settle_epoch_v2 237 M, withdraw_v2 928 M. v1 was deposit 877 M, swap 1,242 M, settle_epoch 188 M, withdraw 923 M. provide_v2's `.arcis` is 11.2 MB, over one raw-circuit account (10 MiB), so it registers in two chunks. Arcium's fee is 10,000 lamports plus 1 lamport per million ACU, about 0.00001 SOL per step.

### The app on localnet

`scripts/perps-localnet.sh` runs the whole thing on this machine: a fresh localnet with the existing build, a seeded SOL/USDC pool with perps on, live SOL, BTC and ETH prices copied in every 3 s, the agent's own liquidation and epoch keepers, and the app on **http://localhost:3010/perps**. It takes a few minutes, most of it registering circuits. In another terminal:

```sh
scripts/perps-localnet.sh fund <address>   # 10 SOL and 5,000 test USDC for the app's dev wallet
scripts/perps-localnet.sh price ETH -50%   # hold a market there: the keeper liquidates what falls under
scripts/perps-localnet.sh price live       # follow the live prices again
scripts/perps-localnet.sh pause            # no new positions, until `resume`
scripts/perps-localnet.sh cap BTC 0        # announce a new cap a side, in USD; the keeper applies it
```

**To try the setup form:** `SETUP=1 scripts/perps-localnet.sh` leaves perps off and gives the pool to a throwaway LP wallet. It prints how to use that wallet in the browser, and the keeper's keys to type in.

**With real price posting:** `PYTH=1 scripts/perps-localnet.sh` copies Pyth's receiver, Wormhole and push-oracle programs from devnet (reads only, `scripts/pyth-localnet.ts`) and starts a pool that takes prices from Pyth alone. The app then posts them before each order, as it would on devnet. It needs `PYTH_API_KEY` in the environment; the poster key is a throwaway. `price` does nothing useful there.

- **To see a refusal from the chain,** open two $300 ETH longs in one epoch (about a minute). ETH is capped at $500 a side, and the app sees only the last epoch's totals, so the second passes the preview and the circuit refuses it. An idle epoch settles right after its first order, so place both just after a settle.
- It refuses to start if port 8899 or 3010 is taken or Arcium nodes are up. Ctrl-C stops only what it started and restores `Anchor.toml`. No env file is written, and it talks to no RPC but 127.0.0.1.

## Real clusters (devnet)

A build for devnet or mainnet leaves out `--features localnet`. That build differs in four ways:
- **Program id.** `declare_id!` is cfg-gated: the localnet build keeps `9jq8…fLcan` (keypair in `keys/`, never deployed), and every other build is **`FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo`**. Its keypair is `~/.config/solana/shade_pool-devnet.json`, outside the repo. `Anchor.toml` has it under `[programs.devnet]`, and `Arcium.toml` has `[clusters.devnet] offset = 456`.
- **Circuits.** Every circuit is registered as `CircuitSource::OffChain`, under a GitHub release tag pinned by hash (`CIRCUIT_BASE_URL`, `shade-pool-circuits-v2` since v2; v1 stays published for the history). The curve-pool circuits `swap_amm_v4` and `provide_amm_v4` are under their own tag, `shade-pool-circuits-v4` (`CIRCUIT_BASE_URL_V4`), published 2026-12-29 at `0b45c22`. Before the v2 upgrade, upload the five `build/*_v2.arcis` files and a `SHA256SUMS` under that tag. Never replace files under an existing tag. Ask before publishing.
- **Price ranges (Phase B, 2026-12-29).** `init_amm_pool` takes `price_min`/`price_max` in `AmmParams` (both 0 = full range). The circuits are unchanged, so there is no new release; the ranged program is built to `target/devnet-v5/` (1,117,560 bytes) and not yet deployed. `scripts/devnet-curve-pool.ts` takes an optional range as its last two arguments.
- **No stub price.** `set_price` isn't compiled in, and `init_pool` refuses `price_source = stub` (`StubPriceNotAllowed`).
- **Rent.** The v2 program is 882,912 bytes: **2.2739 SOL** of devnet rent, about 0.0026 SOL per KB (v1 was 806,320 bytes and 2.077 SOL). The v1 → v2 upgrade kept about 0.197 SOL more. A first deploy also needs about 0.052 for `arcium deploy --skip-deploy`. State the cost and ask before spending devnet SOL.

### Build

Build order matters: `circuit_hash!` reads `build/<name>.hash` at compile time, so build the circuits first.

```sh
arcium build --skip-program --skip-keys-sync       # circuits
anchor build --ignore-keys -- --features transfers 2>&1 | tee build.log  # devnet program: check e_flags (ELF offset 48) is 0x3. Never this feature for mainnet
scripts/check-stack.sh build.log                   # refuse a build whose functions overflow the stack
mkdir -p target/devnet && cp target/deploy/shade_pool.so target/idl/shade_pool.json target/devnet/
anchor build --ignore-keys -- --features localnet,transfers  # back to the localnet build for the local suite
```

`target/idl/shade_pool.json` is what the test loads, and it carries the program id. Before a devnet run, put the devnet IDL back: `cp target/devnet/shade_pool.json target/idl/`. Rebuild the localnet variant afterwards.

### Deploy

```sh
solana program deploy target/devnet/shade_pool.so \
  --program-id ~/.config/solana/shade_pool-devnet.json \
  --url "$HELIUS_DEVNET_RPC" --use-rpc --buffer <buffer-keypair>
```

Then `arcium deploy --skip-deploy` with cluster offset 456 (see the spike README for the flags) to initialise the MXE. Keygen on the devnet cluster can take minutes; the test waits up to 5.

### Perps on devnet: cost and order (upgraded 2026-12-31, perps not turned on)

Hub and perps go up in one upgrade. This covers both.

Measured 2026-12-30, before the upgrade: the program went from 1,117,560 bytes to 2,070,784 (2,070,984 as deployed).

| What | SOL | Paid by |
|---|---|---|
| Program growth, 953,224 bytes | 2.4546, locked | deployer `4SQP…DvPQ` |
| Upload fees, about 2,050 transactions | about 0.010 | deployer |
| Four perps circuits (`perp_v5`, `liquidate_v5`, `collect_v5`, `settle_epoch_v3`) | about 0.004, locked | deployer |
| `init_perps` | 0.003, locked | the pool's LP wallet |
| **Total spent**, before the hub's own circuits and accounts | **about 2.47** | |
| Upload buffer | 5.3327, returned when the upgrade lands | deployer |
| Keeper's fee balance | about 0.05, a float | |

- **The deployer needs about 7.8 SOL at the peak**; about 5.3 comes back. It held 0.2423 on 2026-12-29.
- **A trader pays** 0.002 SOL of rent the first time they use each of their three slots, then about 0.00002 an order. BTC's and ETH's Pyth push accounts already exist.
- **A smaller build doesn't work.** Optimising for size (`opt-level = "s"`) would save 0.6 SOL, but the order and liquidation callbacks then needed 4,288 bytes of stack against a limit of 4,096. On localnet the first order's callback reported success and saved nothing, which left the pool stuck. `scripts/check-stack.sh` catches this.

**Order:** publish the `_v5` circuits (hub and perps) under the tag `shade-pool-circuits-v5` and `settle_epoch_v3` under `shade-pool-circuits-v3`; upgrade the program and create the hub right after (`scripts/devnet-hub.ts init --send`); `scripts/devnet-comp-defs.ts` with the new IDL; move the pool to the hub; start the agent with `PERP_KEEPER=1 POOL_KEEPER=1 EXECUTION_ENABLED=1` and fund the keeper; add liquidity; **Set up perps** in the app.

**The app's pool (`7Fow…3fa6`) moved to the hub on 2026-12-31.** Its stall and exit periods are now 216,000 slots (about a day), and no user holds shares. Before perps:
- It holds about 0.648 SOL and 21.2 USDC, about $60. That fits one $30 SOL long and no $30 short. Add liquidity or lower the smallest position in the form.
- Trading opens as soon as `init_perps` runs if no user holds shares then, or a day later if any does. So run it before anyone adds liquidity as a user.

### Test on devnet

```sh
cp target/devnet/shade_pool.json target/idl/
ARCIUM_CLUSTER_OFFSET=456 ANCHOR_PROVIDER_URL="$HELIUS_DEVNET_RPC" ANCHOR_WALLET=~/.config/solana/id.json \
  npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool.ts
```

The same suite, with `LOCALNET = false`:
- **Pricing.** The main pool prices from Pyth's devnet SOL/USD push account (`7UVim…LiE`). That account lags by about 30 s, so before each refresh the suite posts a fresh Hermes update to it through the Pyth receiver (needs `PYTH_API_KEY` in `.env.devnet`; about 2 transaction fees per post, the update account is closed afterwards) with the confidence and skew terms off, so ask and bid are exactly the fee either side of the pool's price. The test refreshes before each swap (`max_price_age_secs` = 30 on this test pool) and computes every expectation from the price it just stored.
- **Amounts** shrink 100×: the LP seeds 0.1 base and 30 quote, and users deposit 10 quote or 0.1 base. The test mints its own SPL tokens, so they cost only rent.
- **Skipped:** the escape hatch (it stops Docker nodes), and the Pyth guards that each need a pool of their own (`FeedMismatch`, `WideConfidence`, `StalePrice`) or the stub (`WrongPriceSource`). The Rust unit tests and the localnet suite cover them. `BadFeed` and the live-feed cross-check still run.
- **Added:** once the last epoch settles, the LP removes its whole reserve.
- **Persistent fixtures.** The program can't close pools, vaults or ledgers, and mints can't be closed, so devnet runs reuse them:
  - The test signers (users a, b, c, the whale, the agent, the stranger, and the owner of the "someone else's account" check), their x25519 keys and the 4 test mints live in `~/.config/solana/shade-pool-devnet-fixtures.json` (mode 600, never in the repo; override with `POOL_FIXTURES`). The file is written before anything is spent.
  - An existing pool and ledgers are reused. A reused ledger's balance is read from its opening, a leftover delegate is revoked, and the delegate's daily limit allows for trades already made today.
  - A run ends by withdrawing what's left in every ledger, so custody ends empty.
- **Give-back**, in `after()`, failure or not:
  - each computation's rent is claimed back to its payer right after its step; `after()` retries any that failed;
  - burn and close every throwaway token account, rent to `REFUND_TO`, and sweep every throwaway signer to `REFUND_TO` (env `POOL_REFUND_TO`, default `2H89…aB4`);
  - fixture signers keep their SOL and token accounts for the next run. With **`POOL_SWEEP_ALL=1`**, their token accounts (and the LP's for the fixture mints) are burned and closed and their SOL swept to `REFUND_TO` as well.

  Payers are topped up to what their own steps lock (ledger rent if new, 3 computation accounts, Arcium fees), on localnet too.
- **Cost:** the first run puts about 0.06–0.07 SOL into rent the program can't return (2 pools with 4 vaults each, 4 mints, 4 ledgers, the comp defs), and parks about 0.13 SOL in the fixture signers (recoverable with `POOL_SWEEP_ALL=1`). Each later run costs about 0.003 SOL in fees and Arcium's per-step fee.

### Test from the app (Swap and Pool pages)

The app trades a **real-asset pool**: wrapped SOL (`So111…112`) / Circle devnet USDC (`4zMMC9sr…DncDU`), separate from the suite's fixture-mint pools. Whoever creates it from `/pool` becomes its `lp_authority` and seeds its reserve, as a protocol LP would on mainnet. The pool address is derived from the two mints, so devnet needs no env. Overrides: `NEXT_PUBLIC_SHADE_POOL_PROGRAM_ID`, `NEXT_PUBLIC_SHADE_POOL_BASE_MINT`, `NEXT_PUBLIC_SHADE_POOL_QUOTE_MINT`, `NEXT_PUBLIC_ARCIUM_CLUSTER_OFFSET`. The agent reads `SHADE_POOL_PROGRAM_ID`, `SHADE_POOL_BASE_MINT`, `SHADE_POOL_QUOTE_MINT`, `SHADE_POOL_PYTH_ACCOUNTS` and `ARCIUM_CLUSTER_OFFSET`. Mainnet is refused on both sides.

1. Circle's faucet (faucet.circle.com) for devnet USDC.
2. `/pool/sol-usdc` → **Pool admin (protocol LP)**: **Create pool** (about 0.013 SOL of rent the program can't return; parameters `DEVNET_APP_POOL_PARAMS`: 20 bps, 150-slot epochs, 15 s price age), then add SOL and USDC to the reserve, then **Start first epoch** (swaps wait for the first settle).
3. `/swap`: **Unlock** (one `signMessage`; the ledger's x25519 key is derived from the signature and kept in memory only, so the same wallet recovers it anywhere), **Shield** (the first also creates the ledger, about 0.0023 SOL), swap privately, wait for the epoch to settle (**Settle now** appears once the epoch is due and has orders; the agent's keeper also settles), **Unshield** (SOL arrives unwrapped, with a second signature; it waits for the epoch of your last swap or provide).
4. `/pool/sol-usdc`, tabs **Details / Add / Withdraw**: **Add** moves custody into the reserve for shares, **Withdraw** takes shares back to custody as SOL or USDC. Both land at the next settle.
5. **Agent access** is in the account drawer. It names the enclave's delegate and its ledger key (both from the attested statement, v2) with per-trade caps and a daily count, and tops up the delegate's fee SOL. Then run the agent with `CHAIN=solana MARKET=shadepool EXECUTION_ENABLED=1` (and `POOL_KEEPER=1` to settle on the timer; fund the keeper address it logs at boot with about 0.01–0.05 SOL). The agent can't read the balance until the ledger's next shield, swap or unshield after naming it: `set_delegate` only stores the key, and the program re-seals the agent's copy at the next MPC step. Until then it holds and says so once per evaluation interval.

**Price posting.** The app pool takes a price at most 15 s old, and no devnet SOL/USD account is that fresh on its own. So a fresh Hermes update is posted into Pyth's shard-0 push account (`7UVim…`, `PYTH_SOL_USD_PUSH_ACCOUNT`) before each swap, the same as `pushPythPrice()` in the suite (`@shade/shared/pythPost`, about 0.00003 SOL a post):
- **`/swap`:** the wallet signs the swap (always with `refresh_price` from `7UVim…`), then `POST /api/pyth/post` posts the price, then the browser sends. A slow approval can't age the price. The server holds the Hermes key and a small fee payer (`PYTH_API_KEY`, `PYTH_POSTER_SECRET` in `app/.env.local`). It skips the post when `7UVim…` is under 5 s old, and caps posts at 20 a minute in total and requests at 12 a minute per account. It never sees the order. **A perps order needs three prices** (`{"prices":"perps"}`: SOL, BTC and ETH): the page posts them, reads the pool again and sizes the order, the wallet signs, and the server posts again if they are over 5 s old. The order's transaction refreshes all three on chain. Wallets that can only sign-and-send post before the prompt instead.
- **Agent:** `ConfidentialSwapExecutor` posts in the enclave, paid by the delegate key, then re-prices and refuses below the approved minimum. Only with `EXECUTION_ENABLED=1`. Quotes for the model use prices up to 120 s old: they're estimates, and execution re-checks.

Each MPC step's computation-account rent is claimed back: the browser keeps unclaimed offsets in `localStorage` and prepends up to four claims to the next step it sends.

**Risks of the app pool:**
- **No on-chain minimum out.** The browser and the agent re-price against the freshest Pyth update just before sending and refuse below the quoted minimum, but the price can still move between send and fill (bounded by the price-age limit and the epoch). A `min_out` circuit input is a follow-up.
- **Circle's devnet USDC has a freeze authority.** A frozen custody or reserve account would make a settle callback fail, the open "stuck settle" item.
- **`init_pool` is permissionless.** Anyone could create the SOL/USDC pool first and become its LP. Acceptable on devnet; an admin gate is a pre-mainnet item.
- **Comp defs** must exist on the cluster (the suite's first devnet run registers them). Until then the app says the pool's circuits aren't registered.

**Licence note.** The browser and agent seal orders with Arcium's Rescue cipher, **vendored** from `@arcium-hq/client` 0.20.0-rc.4 into `packages/shared/src/arcium/` (GPL-3.0-only, attribution in each file and in its README) rather than depending on the package, whose bundle pulls Node `crypto`, web3.js and Anchor into the browser. It is golden-tested byte for byte against the package. GPL-3.0 obligations apply to any distribution of the app or agent that includes it; revisit before a closed-source release.

## Layout

| Path | Purpose |
|---|---|
| `encrypted-ixs/src/lib.rs` | Arcis circuits: `deposit`, `swap`, `settle_epoch`, `withdraw`, the hub's `_v5` set, and private transfers (`_v6`) |
| `programs/shade_pool/src/lib.rs` | Anchor program: pool and liquidity, ledger and delegate, queues, callbacks, escape hatch |
| `programs/shade_pool/src/hub.rs` | The hub: balances shared by every pool, its rules, callbacks and exit modes |
| `programs/shade_pool/src/notes.rs` | Private transfers: notes, claims, their exit mode |
| `programs/shade_pool/src/perps.rs` | Perps: accounts, limits, share value, liquidation, exit |
| `tests/shade_pool.ts`, `tests/shade_pool_amm.ts`, `tests/shade_pool_perps.ts`, `tests/shade_pool_hub.ts`, `tests/shade_pool_notes.ts` | The localnet suites: oracle pool, curve pools, perps, the hub, private transfers. The last two end with the hub in exit mode, so each needs a fresh localnet. The first three put their pools back on per-pool ledgers (`tests/legacyPool.ts`, localnet builds only). Each stops the cluster's nodes, so run them one at a time |
| `tests/fixtures/perp-vectors.txt` | Golden values from `perps.ts` that `cargo test` holds the program to |
| `scripts/hub-vectors.cjs` | Makes the hub client's test vectors (`packages/shared/test/fixtures/hub-vectors.json`) |
| `scripts/perps-sim.ts`, `perps-sim.json` | The liquidation and LP simulation, and its last results |
| `scripts/perps-localnet.sh`, `perps-localnet.ts` | The app, a pool with perps and its keepers on localnet |
| `keys/shade_pool-keypair.json` | **Localnet-only** program keypair. Never deploy it |
