# Public DEX: permissionless pool creation

_Written 2026-12-28. **Status: superseded 2026-12-29.** Sohil chose to extend our own `shade_pool` with AMM (curve) pools instead of a factory over Meteora, and to build them before perps v3. Nothing below was built. The Phase 0 findings stay as background on Meteora._

## What replaced it (2026-12-29)

Curve pools inside `shade_pool` (`solana/pool`), private like the oracle pool:

- **Creation:** `init_amm_pool`. Anyone deposits both tokens; their ratio sets the price. The fee is one of 5, 30 or 100 bps. 1,000 shares are locked forever, and the creator's shares can't leave before a lock the creator picks, in exit mode as well (so forcing exit mode only delays the creator).
- **One live pool per pair and fee.** The pool address carries an index, and an `AmmSlot` account points at the live one. A new pool may take over only when the live one is in exit mode or emptied down to its locked shares, so a dead pool never blocks a fee tier.
- **Swaps:** `swap_amm` queues `swap_amm_v4`, a sealed order (direction, amount, minimum fill). The circuit prices it along x·y=k against the reserves at the epoch's start, plus what this epoch already paid in on that side. It uses a second-order expansion that always pays at most the exact curve and only divides by public numbers. It refuses an order past the per-epoch flow cap (default 10% of the reserve) or below its minimum, and never fills it worse.
- **Liquidity:** `provide_amm` / `provide_amm_v4`, two-sided at the reserve ratio; removal pays both tokens pro rata.
- **Settle** moves only the epoch's net, as on the oracle pool, then sets the pool's price to the reserves' spot price. That price drives share values and exit mode.
- **Price range (Phase B, built 2026-12-29):** a creator may concentrate the pool between two prices `[price_min, price_max]` (at least 1% apart, under 2^31 apart; both 0 is full range). The pool is then x·y=k on virtual reserves, the real ones plus offsets `L/√p_max` (base) and `L·√p_min` (quote), with `L` solved from the real reserves each time; only the two bounds are stored. The program passes the virtual reserves to the unchanged `swap_amm_v4` as its pricing reserves and the real ones for solvency, so a swap that would take the price past a bound (more than the pool really holds) is refused, and no new circuit was needed. Liquidity moves stay pro rata on the real reserves, which scales `L` with them. The range math is integer-only, every step within u128, mirrored step for step by `amm.ts` (`rangeOffsets`) and `lib.rs` (`amm_offsets`) with shared golden values. The settle sets the price from the virtual reserves, held inside the range. A ranged pool mints quote plus base at its opening price (full range: exactly 2 × quote, as before).
- The `Pool` layout is unchanged. Curve-only state lives in `AmmConfig` and `AmmSlot`, so the deployed devnet pool keeps working. The range sits in bytes 8–24 of `expected_feed_id`, which a curve pool never uses for a feed (its index is in bytes 0–8): the settle callback needs it with only `Pool` loaded, and pools created before ranges read as full range.

The spec the circuits mirror is `packages/shared/src/amm.ts`. Status and next steps are in `ROADMAP.md` ("Private AMM pools in shade_pool").

Audience: Sohil, and any session that builds this.

## What we're building

Anyone can create a liquidity pool, either an **AMM** or a **CLMM**, by depositing at least a minimum of base and quote. The fee is fixed when the pool is created. Our UI lists the pool if its tokens pass a screen.

A later phase adds a private pool and a token launch, where launched tokens graduate into pools (Phase 4 below).

### Decided 2026-12-28 (Sohil)

| Question | Decision |
|---|---|
| Pool engine | **Canonical Meteora programs**, not forks. **DAMM v2** (`cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`) is the AMM; **DLMM** (`LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo`) is the CLMM. They're audited, and Jupiter already routes both |
| Minimum deposit | **Enforced on chain** by our own factory program |
| Who can create | **Anyone, but tokens are screened.** The UI lists a pool only if its tokens pass chain-fact predicates |
| Timing | **Plan now, build after perps** |

## What "on chain" can and can't mean

Meteora's programs are permissionless. Anyone can create a DAMM v2 or DLMM pool directly, bypassing our factory, and nothing we deploy can stop that. So:

- **Our pools** are the ones the factory created. Each gets a `PoolRecord` PDA. The list in our UI comes from `PoolRecord`s, filtered by the token screen.
- **A minimum deposit means nothing without a lock**, because the creator could withdraw it in the next block. So the factory locks the initial position in the same transaction. That lock is the anti-rug guarantee; the minimum on its own isn't one.

## Phase 0 findings (2026-12-28, read-only)

Sources: public RPC (`getAccountInfo`, `getProgramAccounts`, `getMinimumBalanceForRentExemption`), DAMM v2 source at `github.com/MeteoraAg/damm-v2` (`programs/cp-amm/src/instructions/initialize_pool/*`, `ix_lock_position.rs`, `ix_permanent_lock_position.rs`, `state/config.rs`), and the DLMM IDL in `@meteora-ag/dlmm` 2.0.1.

**(e) Deployed:** both programs are executable on devnet and mainnet at the IDs above.

**(a) DAMM v2 configs:** 778 configs on devnet and 774 on mainnet. **672 on each have `pool_creator_authority = default`** (public).
- `initialize_pool` (static config) accepts any payer when the config is public (`ix_initialize_pool.rs`, the `pool_creator_authority` check). So **v1 needs nothing from Meteora**: each fee tier is a public static config, and the factory CPIs with its PDA as `payer`.
- The pool PDA is `[POOL_PREFIX, config, max(mintA,mintB), min(...)]`. That allows one pool per pair per config, so a pair can have one pool for each fee tier.
- **`creator` is an unchecked account and receives the position NFT**, while **tokens come from `payer_token_a/b`**. So the factory moves the creator's tokens into PDA-owned token accounts and CPIs, all inside the creator's own transaction, and the NFT goes straight to the creator.
- A **dynamic config** (`initialize_pool_with_dynamic_config`) requires `pool_creator_authority` to **sign**. A dynamic config keyed to our factory PDA would give custom fees plus exclusivity (only the factory can create under it). Configs are created by Meteora's operator, so this is a **request to Meteora**, for later rather than v1.
- **No partner-fee field in DAMM v2 `Config`** (unlike DBC). Protocol fees go to Meteora. Our revenue has to come from the factory itself (see open decisions).

**(b) Customizable pools:** `initialize_customizable_pool` is permissionless and the creator chooses the fees. But its PDA is `[CUSTOMIZABLE_POOL_PREFIX, mintA, mintB]`, **one per pair across all of Meteora**. Anyone can front-run that slot. **The factory doesn't use it.** It uses static configs, and later our own dynamic config.

**Locks, DAMM v2:**
- `lock_position(VestingParameters)` locks liquidity with a cliff plus periodic vesting, up to the program's max vesting duration.
- `permanent_lock_position(amount)` locks it forever; fees stay claimable.
- Both are signed by the position's owner (or a delegate with `LockPosition` permission). The creator signs the factory transaction, so the factory can CPI the lock with that signature.

**(c) Locks, DLMM: not settled.**
- `PositionV2` has a `lock_release_point`. The only setter in the IDL is `initialize_position_by_operator(lower_bin_id, width, fee_owner, lock_release_point)`, which needs an `operator` signer. Whether a permissionless or customizable pair accepts it from any operator isn't visible in the IDL, because the DLMM program source isn't in the public repo we checked.
- **Phase 1 must settle this with a devnet simulation** before `create_clmm_pool` is designed.
- Fallback if it fails: the factory owns the CLMM position through a per-pool PDA, with only a time-gated `release` to the creator and a pass-through `claim_fees`. It has no admin path. That's a contract holding the creator's own liquidity, which keeps the non-custodial line.

**DLMM pair creation:**
- `initialize_customizable_permissionless_lb_pair2(CustomizableParams)` lets the creator set `bin_step` and `base_factor`, so the fee is chosen at creation without needing presets.
- It also has `creator_pool_on_off_control` and `has_alpha_vault`. **The factory must force `creator_pool_on_off_control = false`**, because a creator who can switch trading off has a rug lever. It must also force `has_alpha_vault = false` in v1.

**(d) Rent (devnet, the same on mainnet):**

| Account | Bytes | SOL |
|---|---|---|
| DAMM v2 `Pool` | 1,112 | 0.0032 |
| DAMM v2 `Position` | 408 | 0.0014 |
| DLMM `LbPair` | 904 | 0.0027 |
| DLMM `Oracle` | 3,232 | 0.0087 |
| DLMM `PositionV2` | 8,120 | 0.0212 |
| DLMM `BinArray` (sampled) | 10,136 | 0.0264 |
| SPL token account / mint | 165 / 82 | 0.00075 / 0.00054 |

Estimates:
- **A DAMM v2 pool costs about 0.01 SOL** (pool, position, NFT mint and account, two vaults, the `PoolRecord`, and a vesting account if locked).
- **A DLMM pool costs about 0.06–0.11 SOL**: the pair, oracle and position, plus one or two bin arrays and the bitmap extension, which aren't refunded.
- `agent/src/adapters/meteora.ts` budgets 0.052 SOL per bin array from the SDK's `quoteCreatePosition`, against the 0.026 SOL measured on the sampled account here. Use the SDK quote for budgets, since the sampled account may be an older size.
- State the cost before any devnet test.

## Design

### `shade_dex_factory` (new Anchor workspace `solana/dex/`)

- **`FactoryConfig`** PDA, with:
  - `admin`, the multisig on mainnet;
  - an allow-list of quote mints (USDC, wSOL) with `min_quote` for each;
  - allowed DAMM v2 static configs (the fee tiers we offer) and the allowed DLMM `bin_step`/`base_factor` pairs;
  - `min_lock_secs` and whether a permanent lock is allowed;
  - the creation fee and its recipient.

  The admin can change parameters but can't touch any pool or position.
- **`create_amm_pool(config, sqrt_price, base_amount, quote_amount, lock)`**, signed by the creator, does all of this in one instruction:
  1. Checks the quote mint is allow-listed, `quote_amount ≥ min_quote`, `base_amount > 0`, and that the config is allowed. Below the minimum is **rejected, never clamped**. Only the quote side can be priced, because a new base token has no oracle.
  2. On-chain base-mint checks: freeze authority is `None`; Token-2022 extensions are on an allow-list, which rejects TransferHook, PermanentDelegate, a non-zero TransferFee, DefaultAccountState=Frozen, and NonTransferable.
  3. Moves the creator's tokens into factory-PDA token accounts, then CPIs `initialize_pool` with payer = factory PDA and creator = the user.
  4. CPIs `lock_position`, or `permanent_lock_position` if the creator chose it, signed by the creator.
  5. Charges the creation fee, if one is set, and writes `PoolRecord {venue, pool, creator, base, quote, config/fee, lock_until | permanent, created_at}`.
- **`create_clmm_pool(...)`** does the same through DLMM's customizable pair: on/off control off, no alpha vault, range ≤ `LP_MAX_DLMM_BINS` so it fits in one transaction. The lock mechanism depends on the Phase 1 result above.
- **No custody:** tokens sit in PDA accounts only inside the creator's own transaction.
- **IDLs** are vendored with `declare_program!`, not a path dependency (the pattern in Ventari's `SELF_CONTAINED_LAUNCHPAD_PLAN.md`).

### Token screen, shared

- `packages/shared/src/tokenScreen.ts`: `screenToken(facts) → { pass, reasons }`, where **UNKNOWN is a fail**.
- Checks: mint and freeze authority, Token-2022 extensions, top-10 holder share, token age, TVL and volume floors.
- `guardrails.ts` imports it for agent LP opens. This is the predicate allow-list already planned in ROADMAP (Meteora and memecoin follow-ups), built once. The app uses it for listing.
- The on-chain factory checks the subset it can see (authorities, extensions). The rest (holders, age, volume) is off-chain and only affects listing.

### App

- `/pool` gets two tabs: **Private pools** (today's `shade_pool`) and **Public pools** (factory pools that pass the screen, showing fee, lock and screen status).
- **`/pool/create`** wizard: pick AMM or CLMM, pick the tokens, pick a fee tier, set the initial price (and the range for a CLMM), enter amounts, check the lock and the screen preview, then the wallet signs. The transaction is built in the browser behind `app/lib/client/dex.ts`, with a mock adapter (rule 5).
- The public pool page reuses `PoolDetail`, `LiquidityPanel` and `PositionPanel` from `app/components/pool/`, fed by a DAMM v2 or DLMM data source.
- An indexer on the server reads `PoolRecord`s and public pool stats. These are public chain data, not strategy data, so rule 3 holds.
- A `PreviewNote` stays on every page while this is on devnet (rule 4).
- Swaps: Jupiter routes canonical Meteora pools on mainnet. On devnet, swap through the Meteora SDKs directly.

### Agent

- DLMM factory pools already work with `MeteoraLpVenue` (`agent/src/adapters/meteora.ts`).
- Add `agent/src/adapters/dammV2.ts`, an `LpVenue` plus a mock, so LP agents can provide to AMM pools.

## Phases

- **Phase 0:** done (above).
- **Phase 1 (after perps):**
  - settle DLMM locking with a devnet simulation;
  - build the factory program with LiteSVM/bankrun tests against cloned DAMM v2 and DLMM. Tests: below the minimum is rejected; a freeze-authority mint is rejected; a disallowed extension is rejected; a locked position can't be withdrawn before `lock_until`; the position NFT ends up with the creator;
  - write `tokenScreen.ts` and its tests.
- **Phase 2:** the create wizard, the Public pools tab and pool page, the indexer and the mock adapter.
- **Phase 3:** the `dammV2.ts` LP venue. One AMM pool and one CLMM pool created on devnet through the wizard, with the cost stated first and rent reclaimed where possible.
- **Phase 4 (future, gated on counsel):** a private pool and token launch.
  - **Private CPMM on Arcium:** sealed orders are netted per epoch, and the curve moves by **net flow only**. Launch tokens have no Pyth feed, so `shade_pool`'s oracle pricing doesn't carry over and a curve is required. It leaks each epoch's net flow, the same trade-off already accepted for `shade_pool`.
  - **Launch:** a Ventari-style curve (treasury split, refund on failure; `s-singh18/ventari`, `ventari_dbc_launchpad`) with sealed buys in the encrypted ledger. It graduates into the private CPMM, or into DAMM v2 through this factory.
  - **Constraints:**
    - never price a pooled NAV from the token's own pool ([lp-privacy-pool.md](lp-privacy-pool.md) §2);
    - the Arcium exit hatch has to cover deployed liquidity (same doc, §4);
    - the LP on a public AMM publishes what the pool does (same doc, §3).

## Open decisions

1. **Minimums and lock.** Mainnet default minimum quote: for example 500 USDC or 5 SOL; tiny on devnet. Minimum lock: for example 30 days, and whether a permanent lock is offered or required.
2. **Revenue.** DAMM v2 has no partner fee, so the options are a flat creation fee in the factory, or a dynamic config from Meteora with a fee arrangement.
3. **Mint authority.** Whether the screen also requires a revoked mint authority, which excludes launch tokens that keep it for vesting.
4. **Counsel.** A counsel check on a permissionless DEX front end plus a launchpad. The launch phase is gated on counsel anyway.
5. **Dynamic config.** Whether to ask Meteora for a dynamic config keyed to the factory PDA, which gives custom fees and exclusive creation.

