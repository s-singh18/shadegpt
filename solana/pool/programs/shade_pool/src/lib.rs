// shade_pool: confidential swaps against our own pool, on Arcium (v2: users' reserve positions).
//
// Each user (or the user's agent, as a capped delegate) holds an encrypted balance in a per-owner
// Ledger: custody (quote, base), which is tradable, and shares of the reserve, which earn the fee
// and are not. A swap debits one custody balance and credits the other at the pool's price; a
// liquidity move (`provide`) turns custody into shares or shares back into custody at the reserve's
// value per share. No token moves for either. Once per epoch, settle_epoch reveals one net amount
// per asset and the net change in shares, and only that net crosses between the two sets of token
// accounts the pool owns:
//
//   custody_{base,quote}  backs users' custody balances 1:1. Deposits (shield) come in here,
//                         withdrawals (unshield) and exits go out.
//   reserve_{base,quote}  the pool's inventory: the other side of every swap, where the fee accrues.
//                         Owned in shares by `lp_authority` (protocol_shares, public) and by users
//                         (encrypted in their ledgers). Protocol liquidity actions touch only these,
//                         so they can never reach custody.
//
// Promoted from spikes/arcium_ledger (docs/arcium-spike.md). Design: solana/pool/README.md.
//
// Custody rules (memory: solana-vault-decisions, arcium-cluster-exit-decision):
//   - Only the owner withdraws, and only to a token account the owner controls.
//   - The delegate can only swap, within per-trade caps checked inside the circuit and a daily
//     count checked here, on top of the agent's guardrails (packages/shared/src/guardrails.ts).
//   - Escape hatch: every balance change re-commits SHA3-256(quote ‖ base ‖ shares ‖ salt). If a request goes
//     unserved for `stall_slots`, anyone may switch the pool into a one-way exit mode, where owners
//     withdraw by opening their last commitment. Every callback is a no-op in exit mode: a stalled
//     cluster that comes back must not pay anyone twice or break the openings.
//
// Pricing (M2): `refresh_price` reads Pyth on chain, permissionlessly, and the pool pins the feed id.
// The trusted `set_price` stub exists only in the `localnet` feature build.
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use arcium_anchor::prelude::*;
use arcium_client::idl::arcium::types::{ArgumentList, CallbackAccount, CircuitSource};
#[cfg(not(feature = "localnet"))]
use arcium_client::idl::arcium::types::OffChainCircuitSource;
use sha3::{Digest, Sha3_256};

// v2 circuit names: the v1 computation definitions still exist on devnet under the old names, and a
// definition is pinned to its circuit's hash, so every changed circuit needs a fresh name.
const COMP_DEF_OFFSET_DEPOSIT: u32 = comp_def_offset("deposit_v2");
const COMP_DEF_OFFSET_SWAP: u32 = comp_def_offset("swap_v2");
const COMP_DEF_OFFSET_PROVIDE: u32 = comp_def_offset("provide_v2");
const COMP_DEF_OFFSET_SETTLE_EPOCH: u32 = comp_def_offset("settle_epoch_v2");
const COMP_DEF_OFFSET_WITHDRAW: u32 = comp_def_offset("withdraw_v2");
// v4: constant-product curve pools (v3 is perps). Spec: packages/shared/src/amm.ts.
const COMP_DEF_OFFSET_SWAP_AMM: u32 = comp_def_offset("swap_amm_v4");
const COMP_DEF_OFFSET_PROVIDE_AMM: u32 = comp_def_offset("provide_amm_v4");
// Perps (perps.rs): v5 since margin comes from the hub; the settle is still v3. Spec: packages/shared/src/perps.ts.
const COMP_DEF_OFFSET_PERP: u32 = comp_def_offset("perp_v5");
const COMP_DEF_OFFSET_LIQUIDATE: u32 = comp_def_offset("liquidate_v5");
const COMP_DEF_OFFSET_COLLECT: u32 = comp_def_offset("collect_v5");
const COMP_DEF_OFFSET_SETTLE_PERP_EPOCH: u32 = comp_def_offset("settle_epoch_v3");

// v5: the hub (hub.rs).
const COMP_DEF_OFFSET_HUB_DEPOSIT: u32 = comp_def_offset("deposit_v5");
const COMP_DEF_OFFSET_HUB_WITHDRAW: u32 = comp_def_offset("withdraw_v5");
const COMP_DEF_OFFSET_HUB_SWAP: u32 = comp_def_offset("swap_v5");
const COMP_DEF_OFFSET_HUB_SWAP_AMM: u32 = comp_def_offset("swap_amm_v5");
const COMP_DEF_OFFSET_HUB_PROVIDE: u32 = comp_def_offset("provide_v5");
const COMP_DEF_OFFSET_HUB_PROVIDE_AMM: u32 = comp_def_offset("provide_amm_v5");
// v6: private transfers (notes.rs).
const COMP_DEF_OFFSET_SEND: u32 = comp_def_offset("send_v6");
const COMP_DEF_OFFSET_CLAIM_NOTE: u32 = comp_def_offset("claim_v6");

/// Byte offset of an Enc<Mxe> blob (nonce ‖ ciphertexts) inside an account: right after Anchor's
/// 8-byte discriminator. Read at execution time with packed_account, so a computation always sees
/// the state the previous callback wrote, never a nonce captured when it was queued.
const ENC_OFFSET: u32 = 8;
const BAL_LEN: u32 = 16 + 32 * 3;
const FLOW_LEN: u32 = 16 + 32 * 6;

const BPS: u64 = 10_000;
const SECONDS_PER_DAY: i64 = 86_400;
/// `Pool::share_value_e9` is quote base units per share, times this.
pub const SHARE_SCALE: u128 = 1_000_000_000;
/// The share-value history kept on the pool for APR without an indexer: one point an hour, 32 hours
/// (enough for a 24-hour APR; 32 is also the longest array `Default` is derived for).
pub const NAV_POINTS: usize = 32;
pub const NAV_INTERVAL_SECS: i64 = 3_600;

/// v2 pools live at new addresses: their accounts don't fit v1's layout.
pub const POOL_SEED: &[u8] = b"pool_v2";
pub const LEDGER_SEED: &[u8] = b"ledger";
pub const CUSTODY_SEED: &[u8] = b"custody";
pub const RESERVE_SEED: &[u8] = b"reserve";
/// Curve pools: `[AMM_POOL_SEED, base, quote, fee_bps_le, index_le]`. The index lets a dead pool
/// (in exit mode, or emptied) be replaced at the same fee: `AmmSlot` tracks the live one.
pub const AMM_POOL_SEED: &[u8] = b"amm_v1";
pub const AMM_CONFIG_SEED: &[u8] = b"amm";
pub const AMM_SLOT_SEED: &[u8] = b"amm_slot";
/// Shares locked forever when a curve pool is created: nobody owns them, so a pool can never be
/// emptied to zero shares (which also blocks the first-depositor share-inflation attack).
pub const MIN_LOCKED_SHARES: u64 = 1_000;
/// The fees a curve pool may charge, in bps. Mirrors amm.ts `AMM_FEE_TIERS_BPS`.
pub const AMM_FEE_TIERS_BPS: [u16; 3] = [5, 30, 100];
/// The per-epoch flow cap may not pass this share of the reserve: the circuit's second-order
/// pricing pays a positive marginal price only below half the reserve.
pub const MAX_FLOW_BPS_LIMIT: u16 = 2_500;
/// A price range narrower than this (bps of its min) is refused. Mirrors amm.ts.
pub const RANGE_MIN_WIDTH_BPS: u128 = 100;
/// price_max / price_min must stay under 2^31: the range math's fixed-point bounds. Mirrors amm.ts.
pub const RANGE_MAX_RATIO_LOG2: u32 = 31;

/// Where the ARX nodes fetch each circuit, pinned by the SHA-256 compiled in by `circuit_hash!`.
/// On localnet the circuits are uploaded on chain instead (free there), so nothing has to be
/// published to iterate. A circuit change means a new release tag: never replace files under one.
#[cfg(not(feature = "localnet"))]
const CIRCUIT_BASE_URL: &str = "https://github.com/s-singh18/shadegpt/releases/download/shade-pool-circuits-v2";
/// The v4 (curve pool) circuits live under their own tag: the v2 tag's files are never replaced.
#[cfg(not(feature = "localnet"))]
const CIRCUIT_BASE_URL_V4: &str = "https://github.com/s-singh18/shadegpt/releases/download/shade-pool-circuits-v4";

/// The v3 (perps) circuits, under their own tag. Not released yet.
#[cfg(not(feature = "localnet"))]
const CIRCUIT_BASE_URL_V3: &str = "https://github.com/s-singh18/shadegpt/releases/download/shade-pool-circuits-v3";

/// The v5 (hub) circuits, under their own tag. Not released yet.
#[cfg(not(feature = "localnet"))]
const CIRCUIT_BASE_URL_V5: &str = "https://github.com/s-singh18/shadegpt/releases/download/shade-pool-circuits-v5";

/// The v6 (private transfer) circuits, under their own tag. Not released yet.
#[cfg(not(feature = "localnet"))]
const CIRCUIT_BASE_URL_V6: &str = "https://github.com/s-singh18/shadegpt/releases/download/shade-pool-circuits-v6";

#[cfg(not(feature = "localnet"))]
fn circuit_source(name: &str, hash: [u8; 32]) -> Option<CircuitSource> {
    let base = match name.rsplit('_').next() {
        Some("v6") => CIRCUIT_BASE_URL_V6,
        Some("v5") => CIRCUIT_BASE_URL_V5,
        Some("v4") => CIRCUIT_BASE_URL_V4,
        Some("v3") => CIRCUIT_BASE_URL_V3,
        _ => CIRCUIT_BASE_URL,
    };
    Some(CircuitSource::OffChain(OffChainCircuitSource { source: format!("{base}/{name}.arcis"), hash }))
}
#[cfg(feature = "localnet")]
fn circuit_source(_name: &str, _hash: [u8; 32]) -> Option<CircuitSource> {
    None
}

macro_rules! circuit {
    ($name:literal) => {
        circuit_source($name, arcium_macros::circuit_hash!($name))
    };
}

// Localnet builds keep the throwaway id whose keypair is in keys/. Every other
// build gets the devnet id, whose keypair lives outside the repo
// (~/.config/solana/shade_pool-devnet.json), so the localnet key can never be
// the deployed program's upgrade-signing identity.
#[cfg(feature = "localnet")]
declare_id!("9jq8yjLzeEJVsPUJZ3PQNoA9Ncz16F5JCu8w7K5fLcan");
#[cfg(not(feature = "localnet"))]
declare_id!("FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo");

#[arcium_program]
pub mod shade_pool {
    use super::*;

    // ---- computation definitions ---------------------------------------------------------------

    pub fn init_deposit_comp_def(ctx: Context<InitDepositCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("deposit_v2"))
    }
    pub fn init_swap_comp_def(ctx: Context<InitSwapCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("swap_v2"))
    }
    pub fn init_provide_comp_def(ctx: Context<InitProvideCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("provide_v2"))
    }
    pub fn init_settle_epoch_comp_def(ctx: Context<InitSettleEpochCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("settle_epoch_v2"))
    }
    pub fn init_withdraw_comp_def(ctx: Context<InitWithdrawCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("withdraw_v2"))
    }
    pub fn init_swap_amm_comp_def(ctx: Context<InitSwapAmmCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("swap_amm_v4"))
    }
    pub fn init_provide_amm_comp_def(ctx: Context<InitProvideAmmCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("provide_amm_v4"))
    }
    pub fn init_perp_comp_def(ctx: Context<InitPerpCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("perp_v5"))
    }
    pub fn init_liquidate_comp_def(ctx: Context<InitLiquidateCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("liquidate_v5"))
    }
    pub fn init_collect_comp_def(ctx: Context<InitCollectCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("collect_v5"))
    }
    pub fn init_settle_perp_epoch_comp_def(ctx: Context<InitSettlePerpEpochCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("settle_epoch_v3"))
    }

    pub fn init_hub_deposit_comp_def(ctx: Context<InitHubDepositCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("deposit_v5"))
    }
    pub fn init_send_comp_def(ctx: Context<InitSendCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("send_v6"))
    }
    pub fn init_claim_note_comp_def(ctx: Context<InitClaimNoteCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("claim_v6"))
    }
    pub fn init_hub_withdraw_comp_def(ctx: Context<InitHubWithdrawCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("withdraw_v5"))
    }
    pub fn init_hub_swap_comp_def(ctx: Context<InitHubSwapCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("swap_v5"))
    }
    pub fn init_hub_swap_amm_comp_def(ctx: Context<InitHubSwapAmmCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("swap_amm_v5"))
    }
    pub fn init_hub_provide_comp_def(ctx: Context<InitHubProvideCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("provide_v5"))
    }
    pub fn init_hub_provide_amm_comp_def(ctx: Context<InitHubProvideAmmCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, circuit!("provide_amm_v5"))
    }

    // ---- pool setup and liquidity --------------------------------------------------------------

    /// Creates the pool for one pair and its four token accounts. The payer becomes `lp_authority`
    /// and `price_authority` (a multisig on mainnet; the user's own wallet on devnet).
    pub fn init_pool(ctx: Context<InitPool>, params: PoolParams) -> Result<()> {
        params.check()?;
        let p = &mut ctx.accounts.pool;
        p.base_mint = ctx.accounts.base_mint.key();
        p.quote_mint = ctx.accounts.quote_mint.key();
        p.base_scale = 10u64.checked_pow(ctx.accounts.base_mint.decimals as u32).ok_or(PoolError::BadParams)?;
        p.custody_base = ctx.accounts.custody_base.key();
        p.custody_quote = ctx.accounts.custody_quote.key();
        p.reserve_base = ctx.accounts.reserve_base.key();
        p.reserve_quote = ctx.accounts.reserve_quote.key();
        p.lp_authority = ctx.accounts.payer.key();
        p.price_authority = ctx.accounts.payer.key();
        p.fee_bps = params.fee_bps;
        p.epoch_slots = params.epoch_slots;
        p.min_orders = params.min_orders;
        p.stall_slots = params.stall_slots;
        p.lp_exit_delay_slots = params.lp_exit_delay_slots;
        p.max_price_age_secs = params.max_price_age_secs;
        p.quote_decimals = ctx.accounts.quote_mint.decimals;
        p.quote_scale = 10u64.checked_pow(p.quote_decimals as u32).ok_or(PoolError::BadParams)?;
        p.price_source = params.price_source | HUB_FLAG;
        p.expected_feed_id = params.expected_feed_id;
        p.max_conf_bps = params.max_conf_bps;
        p.k_conf_bps = params.k_conf_bps;
        p.k_skew_bps = params.k_skew_bps;
        p.target_base_bps = params.target_base_bps;
        p.max_spread_bps = params.max_spread_bps;
        p.epoch_start_slot = Clock::get()?.slot;
        p.bump = ctx.bumps.pool;
        Ok(())
    }

    /// `lp_authority` adds to the pool's reserve and is credited protocol shares at the reserve's
    /// value per share (the first seed mints one share per quote base unit of value). Allowed
    /// mid-epoch: a fair mint leaves the value per share unchanged, and a bigger reserve only makes
    /// the solvency check each queued order already passed more conservative. Needs a fresh price
    /// whenever the value depends on it (a base seed, or any seed into a reserve holding base).
    pub fn seed_liquidity(ctx: Context<Liquidity>, is_base: bool, amount: u64) -> Result<()> {
        require!(amount > 0, PoolError::ZeroAmount);
        ctx.accounts.pool.require_oracle_pool()?;
        let (rb, rq) = ctx.accounts.reserves()?;
        let now = Clock::get()?.unix_timestamp;
        let minted = {
            let pool = &ctx.accounts.pool;
            require!(!pool.exit_mode, PoolError::ExitMode);
            if is_base || rb > 0 {
                pool.require_fresh_price(now)?;
            }
            let perps = perps::valued(&ctx.accounts.perp_book, pool, now)?;
            let value = pool.value_of(is_base, amount, pool.price, false)?;
            let rv = pool.reserve_value(rb, rq, pool.price)?.saturating_sub(perps.owed);
            // With perps, the LPs' money can be gone while traders' is still there: no share price then.
            require!(rv > 0 || perps.owed == 0, PoolError::NoReserve);
            let minted = shares_for_value(value, pool.total_shares, rv)?;
            require!(minted > 0, PoolError::ZeroAmount);
            minted
        };
        let (reserve, lp) = ctx.accounts.side(is_base)?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer { from: lp, to: reserve, authority: ctx.accounts.lp_authority.to_account_info() },
            ),
            amount,
        )?;
        let pool = &mut ctx.accounts.pool;
        pool.total_shares = pool.total_shares.checked_add(minted).ok_or(PoolError::Overflow)?;
        pool.protocol_shares = pool.protocol_shares.checked_add(minted).ok_or(PoolError::Overflow)?;
        let (rb, rq) = if is_base { (rb + amount, rq) } else { (rb, rq + amount) };
        perps::refresh_limits(&ctx.accounts.perp_book, pool, rb, rq, now)?;
        let owed = perps::valued(&ctx.accounts.perp_book, pool, now)?.owed;
        pool.refresh_share_value_less(rb, rq, owed)?;
        emit!(LiquidityChanged { is_base, amount, added: true, shares: minted });
        Ok(())
    }

    /// `lp_authority` takes `amount` of one asset back out of the reserve, burning protocol shares at
    /// the reserve's value per share (rounded up, in the pool's favour). It can never take more than
    /// its own shares are worth: users' shares stay behind. Only between epochs (no unsettled order
    /// could be counting on it), or in exit mode once `lp_exit_delay_slots` have passed, at the value
    /// per share frozen when exit mode began.
    pub fn remove_liquidity(ctx: Context<Liquidity>, is_base: bool, amount: u64) -> Result<()> {
        require!(amount > 0, PoolError::ZeroAmount);
        // A curve pool's creator uses `remove_amm_creator_liquidity`, which keeps its lock.
        ctx.accounts.pool.require_oracle_pool()?;
        let (rb, rq) = ctx.accounts.reserves()?;
        let clock = Clock::get()?;
        // What open perp positions are owed stays in the reserve, in both modes.
        let perps = if ctx.accounts.pool.exit_mode {
            let pool = &mut ctx.accounts.pool;
            require!(clock.slot >= pool.exit_mode_slot.saturating_add(pool.lp_exit_delay_slots), PoolError::LpExitTooEarly);
            perps::exit_valued(&ctx.accounts.perp_book, pool, rb, rq, clock.slot)?
        } else {
            perps::valued(&ctx.accounts.perp_book, &ctx.accounts.pool, clock.unix_timestamp)?
        };
        let reserve = if is_base { rb } else { rq };
        require!(amount <= perps.free(is_base, reserve) || perps.free(is_base, reserve) == reserve, PoolError::LockedByPerps);
        let burned = {
            let pool = &ctx.accounts.pool;
            let burned = if pool.exit_mode {
                let value = pool.value_of(is_base, amount, pool.exit_price, true)?;
                shares_to_burn(value, pool.exit_total_shares, pool.exit_reserve_value)?
            } else {
                require!(pool.orders_in_epoch == 0 && pool.swaps_pending == 0 && pool.settle_since == 0, PoolError::EpochOpen);
                if rb > 0 {
                    pool.require_fresh_price(clock.unix_timestamp)?;
                }
                let value = pool.value_of(is_base, amount, pool.price, true)?;
                shares_to_burn(value, pool.total_shares, pool.reserve_value(rb, rq, pool.price)?.saturating_sub(perps.owed))?
            };
            require!(burned <= pool.protocol_shares, PoolError::NotEnoughShares);
            burned
        };
        let (reserve, lp) = ctx.accounts.side(is_base)?;
        let signer = ctx.accounts.pool.signer();
        let seeds = signer.seeds();
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer { from: reserve, to: lp, authority: ctx.accounts.pool.to_account_info() },
                &[&seeds],
            ),
            amount,
        )?;
        let pool = &mut ctx.accounts.pool;
        pool.protocol_shares -= burned;
        pool.total_shares = pool.total_shares.checked_sub(burned).ok_or(PoolError::Overflow)?;
        if pool.exit_mode {
            pool.exit_total_shares = pool.exit_total_shares.saturating_sub(burned);
            pool.exit_reserve_value = pool.exit_reserve_value.saturating_sub(pool.value_of(is_base, amount, pool.exit_price, false)?);
        } else {
            let (rb, rq) = if is_base { (rb - amount, rq) } else { (rb, rq - amount) };
            perps::refresh_limits(&ctx.accounts.perp_book, pool, rb, rq, clock.unix_timestamp)?;
            pool.refresh_share_value_less(rb, rq, perps.owed)?;
        }
        emit!(LiquidityChanged { is_base, amount, added: false, shares: burned });
        Ok(())
    }

    /// Localnet-only stand-in for the oracle: `price_authority` posts quote base units per whole
    /// base token. Compiled out everywhere else, so no deployment can be priced by a trusted human.
    /// Real pricing is `refresh_price`.
    #[cfg(feature = "localnet")]
    pub fn set_price(ctx: Context<SetPrice>, price: u64, conf_bps: u16) -> Result<()> {
        require!(price > 0, PoolError::BadPrice);
        let p = &mut ctx.accounts.pool;
        require!(p.source() == PRICE_SOURCE_STUB, PoolError::WrongPriceSource);
        p.price = price;
        p.conf_bps = conf_bps;
        p.price_publish_time = Clock::get()?.unix_timestamp;
        Ok(())
    }

    /// Read the oracle and store the price. **Permissionless**: anyone may call it with any price
    /// update account that passes every check, so the pool is never hostage to one keeper. It only
    /// ever writes a price that is fully verified, on the pinned feed, fresh, and inside the
    /// confidence ceiling — otherwise it errors and the old price stands until it goes stale, at
    /// which point `swap` refuses rather than filling at a guess.
    pub fn refresh_price(ctx: Context<RefreshPrice>) -> Result<()> {
        let p = &mut ctx.accounts.pool;
        require!(!p.exit_mode, PoolError::ExitMode);
        require!(p.source() == PRICE_SOURCE_PYTH_PULL, PoolError::WrongPriceSource);

        let now = Clock::get()?;
        let o = read_pyth_pull(&ctx.accounts.price_update, &p.expected_feed_id, p.quote_decimals)?;
        let spread = p.accept_oracle(&o, now.unix_timestamp, ctx.accounts.reserve_base.amount, ctx.accounts.reserve_quote.amount)?;

        p.price = o.price;
        p.conf_bps = o.conf_bps;
        p.price_publish_time = o.publish_time;
        emit!(PriceRefreshed {
            price: o.price,
            conf_bps: o.conf_bps,
            spread_bps: spread,
            posted_slot: o.posted_slot,
            publish_time: o.publish_time,
        });
        Ok(())
    }

    // ---- ledger --------------------------------------------------------------------------------

    pub fn init_ledger(ctx: Context<InitLedger>, x25519: [u8; 32]) -> Result<()> {
        let l = &mut ctx.accounts.ledger;
        l.pool = ctx.accounts.pool.key();
        l.owner = ctx.accounts.owner.key();
        l.x25519 = x25519;
        l.bump = ctx.bumps.ledger;
        Ok(())
    }

    /// Name the agent's key: `delegate` signs its orders, `delegate_x25519` encrypts them and opens
    /// its copy of the balance. Takes effect for the agent's opening at the next MPC step. With
    /// `can_provide` the delegate may also move custody into the reserve and back (automated
    /// liquidity), within the same caps and daily count; it can never withdraw either way.
    pub fn set_delegate(
        ctx: Context<OwnerLedger>,
        delegate: Pubkey,
        delegate_x25519: [u8; 32],
        max_in_quote: u64,
        max_in_base: u64,
        max_trades_per_day: u16,
        can_provide: bool,
    ) -> Result<()> {
        require_keys_neq!(delegate, ctx.accounts.owner.key(), PoolError::BadDelegate);
        require!(delegate != Pubkey::default() && max_trades_per_day > 0, PoolError::BadDelegate);
        // An all-zero key would seal the agent's opening to nobody's key.
        require!(delegate_x25519 != [0u8; 32], PoolError::BadDelegate);
        let l = &mut ctx.accounts.ledger;
        l.delegate = delegate;
        l.delegate_x25519 = delegate_x25519;
        l.max_in_quote = max_in_quote;
        l.max_in_base = max_in_base;
        l.max_trades_per_day = max_trades_per_day;
        l.delegate_can_provide = can_provide;
        Ok(())
    }

    pub fn revoke_delegate(ctx: Context<OwnerLedger>) -> Result<()> {
        let l = &mut ctx.accounts.ledger;
        l.delegate = Pubkey::default();
        l.delegate_x25519 = [0; 32];
        l.max_in_quote = 0;
        l.max_in_base = 0;
        l.max_trades_per_day = 0;
        l.delegate_can_provide = false;
        Ok(())
    }

    // ---- deposit -------------------------------------------------------------------------------

    /// The owner moves tokens into custody now; the encrypted credit lands at the callback. Until
    /// then the amount is a public pending deposit, which exit mode pays back if it never lands.
    pub fn deposit(ctx: Context<Deposit>, computation_offset: u64, is_base: bool, amount: u64) -> Result<()> {
        require!(amount > 0, PoolError::ZeroAmount);
        let pool = &ctx.accounts.pool;
        require!(!pool.exit_mode, PoolError::ExitMode);
        // Shielding goes to the hub now (`hub_deposit`). Localnet keeps this open to test the wind-down.
        require!(cfg!(feature = "localnet"), PoolError::MovedToHub);
        pool.require_legacy()?;
        require_keys_eq!(ctx.accounts.custody.key(), pool.custody(is_base), PoolError::WrongAccount);
        {
            let l = &ctx.accounts.ledger;
            require!(l.pending_since == 0, PoolError::Pending);
            require!(!l.exited, PoolError::AlreadyExited);
        }
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.source.to_account_info(),
                    to: ctx.accounts.custody.to_account_info(),
                    authority: ctx.accounts.payer.to_account_info(),
                },
            ),
            amount,
        )?;
        let l = &mut ctx.accounts.ledger;
        if is_base {
            l.pending_base = amount;
        } else {
            l.pending_quote = amount;
        }
        l.pending_since = Clock::get()?.slot;
        let ledger_key = l.key();
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(l.agent_key())
            .plaintext_bool(!l.funded)
            .plaintext_bool(is_base)
            .plaintext_u64(amount)
            .build();
        let pool_key = ctx.accounts.pool.key();
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![DepositV2Callback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(ledger_key), writable(pool_key)])?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "deposit_v2")]
    pub fn deposit_v2_callback(ctx: Context<DepositV2Callback>, output: SignedComputationOutputs<DepositV2Output>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(DepositV2Output { field_0 }) => field_0,
            Err(_) => return Err(PoolError::AbortedComputation.into()),
        };
        require_keys_eq!(ctx.accounts.ledger.pool, ctx.accounts.pool.key(), PoolError::WrongAccount);
        let pool = &mut ctx.accounts.pool;
        // After exit mode began, change nothing: the owner is paid from the last commitment plus
        // the public pending amounts.
        if pool.exit_mode {
            return Ok(());
        }
        pool.last_callback_slot = Clock::get()?.slot;
        let l = &mut ctx.accounts.ledger;
        l.store(o.field_0.nonce, o.field_0.ciphertexts, (o.field_1.nonce, o.field_1.ciphertexts), (o.field_2.nonce, o.field_2.ciphertexts), o.field_3);
        l.funded = true;
        l.clear_pending();
        emit!(Updated { ledger: l.key(), commitment: l.commitment });
        Ok(())
    }

    // ---- swap ----------------------------------------------------------------------------------

    /// Queue an encrypted order (buy_base, amount). Signed by the owner, or by the delegate within
    /// its caps. `order_pubkey` must be the signer's x25519 key. Fills at the pool's price with the
    /// fee applied: a buy pays the ask, a sell receives the bid.
    pub fn swap(ctx: Context<Swap>, computation_offset: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 2]) -> Result<()> {
        let now = Clock::get()?;
        let pool = &ctx.accounts.pool;
        require!(!pool.exit_mode, PoolError::ExitMode);
        pool.require_legacy()?;
        require!(pool.flow_seeded, PoolError::NotSeeded);
        require!(pool.settle_since == 0 && !pool.closing, PoolError::Settling);
        pool.require_oracle_pool()?;
        pool.require_fresh_price(now.unix_timestamp)?;
        require_keys_eq!(ctx.accounts.reserve_base.key(), pool.reserve(true), PoolError::WrongAccount);
        require_keys_eq!(ctx.accounts.reserve_quote.key(), pool.reserve(false), PoolError::WrongAccount);
        let (reserve_base, reserve_quote) = (ctx.accounts.reserve_base.amount, ctx.accounts.reserve_quote.amount);
        let (ask, bid) = pool.ask_bid(reserve_base, reserve_quote)?;
        // The circuit pays out of what it is told the reserve holds: leave out what perps may need.
        let perps = perps::holds(&ctx.accounts.perp_book)?;
        let (reserve_base, reserve_quote) = (perps.free(true, reserve_base), perps.free(false, reserve_quote));
        let base_scale = pool.base_scale;
        let open_epoch = pool.epoch + 1;

        let signer = ctx.accounts.payer.key();
        let pool_key = pool.key();
        let l = &mut ctx.accounts.ledger;
        let (max_in_quote, max_in_base) = l.authorize_order(pool_key, signer, order_pubkey, now.unix_timestamp, false)?;
        l.pending_since = now.slot;
        l.swap_epoch = open_epoch;
        let ledger_key = l.key();
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(order_pubkey)
            .plaintext_u128(order_nonce)
            .encrypted_bool(order_cts[0])
            .encrypted_u64(order_cts[1])
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(l.agent_key())
            .packed_account(pool_key, ENC_OFFSET, FLOW_LEN)
            .plaintext_u64(ask)
            .plaintext_u64(bid)
            .plaintext_u64(base_scale)
            .plaintext_u64(max_in_quote)
            .plaintext_u64(max_in_base)
            .plaintext_u64(reserve_quote)
            .plaintext_u64(reserve_base)
            .build();
        let pool = &mut ctx.accounts.pool;
        pool.orders_in_epoch += 1;
        pool.swaps_pending += 1;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![SwapV2Callback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(ledger_key), writable(pool_key)])?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "swap_v2")]
    pub fn swap_v2_callback(ctx: Context<SwapV2Callback>, output: SignedComputationOutputs<SwapV2Output>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(SwapV2Output { field_0 }) => field_0,
            Err(_) => return Err(PoolError::AbortedComputation.into()),
        };
        land_order(
            &mut ctx.accounts.pool,
            &mut ctx.accounts.ledger,
            (o.field_0.nonce, o.field_0.ciphertexts),
            (o.field_1.nonce, o.field_1.ciphertexts),
            (o.field_2.nonce, o.field_2.ciphertexts),
            (o.field_3.nonce, o.field_3.ciphertexts),
            o.field_4,
        )
    }

    // ---- provide (custody ↔ reserve) -----------------------------------------------------------

    /// Queue an encrypted liquidity order (add, is_base, amount): custody into the reserve for shares,
    /// or shares back into custody, at the reserve's value per share. Signed by the owner, or by a
    /// delegate the owner allowed to provide, within its caps and daily count. Like a swap, nothing
    /// moves until the epoch settles, and only as part of the net; the order's direction, asset and
    /// size stay encrypted.
    pub fn provide(ctx: Context<Provide>, computation_offset: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 3]) -> Result<()> {
        let now = Clock::get()?;
        let pool = &ctx.accounts.pool;
        require!(!pool.exit_mode, PoolError::ExitMode);
        pool.require_legacy()?;
        require!(pool.flow_seeded, PoolError::NotSeeded);
        require!(pool.settle_since == 0 && !pool.closing, PoolError::Settling);
        pool.require_oracle_pool()?;
        pool.require_fresh_price(now.unix_timestamp)?;
        require_keys_eq!(ctx.accounts.reserve_base.key(), pool.reserve(true), PoolError::WrongAccount);
        require_keys_eq!(ctx.accounts.reserve_quote.key(), pool.reserve(false), PoolError::WrongAccount);
        let (reserve_base, reserve_quote) = (ctx.accounts.reserve_base.amount, ctx.accounts.reserve_quote.amount);
        let (ask, bid) = pool.ask_bid(reserve_base, reserve_quote)?;
        // Shares are worth the reserve less what perp traders are owed, and only what perps can't need
        // may be withdrawn.
        let perps = perps::valued(&ctx.accounts.perp_book, pool, now.unix_timestamp)?;
        let reserve_value = pool.reserve_value(reserve_base, reserve_quote, pool.price)?.saturating_sub(perps.owed);
        let (reserve_base, reserve_quote) = (perps.free(true, reserve_base), perps.free(false, reserve_quote));
        let total_shares = pool.total_shares;
        // The circuit divides by both: a reserve nobody has seeded has no value per share yet.
        require!(reserve_value > 0 && total_shares > 0, PoolError::NoReserve);
        let base_scale = pool.base_scale;
        let open_epoch = pool.epoch + 1;

        let signer = ctx.accounts.payer.key();
        let pool_key = pool.key();
        let l = &mut ctx.accounts.ledger;
        let (max_in_quote, max_in_base) = l.authorize_order(pool_key, signer, order_pubkey, now.unix_timestamp, true)?;
        l.pending_since = now.slot;
        l.swap_epoch = open_epoch;
        let ledger_key = l.key();
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(order_pubkey)
            .plaintext_u128(order_nonce)
            .encrypted_bool(order_cts[0])
            .encrypted_bool(order_cts[1])
            .encrypted_u64(order_cts[2])
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(l.agent_key())
            .packed_account(pool_key, ENC_OFFSET, FLOW_LEN)
            .plaintext_u64(ask)
            .plaintext_u64(bid)
            .plaintext_u64(base_scale)
            .plaintext_u64(reserve_value)
            .plaintext_u64(total_shares)
            .plaintext_u64(max_in_quote)
            .plaintext_u64(max_in_base)
            .plaintext_u64(reserve_quote)
            .plaintext_u64(reserve_base)
            .build();
        let pool = &mut ctx.accounts.pool;
        pool.orders_in_epoch += 1;
        pool.swaps_pending += 1;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![ProvideV2Callback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(ledger_key), writable(pool_key)])?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "provide_v2")]
    pub fn provide_v2_callback(ctx: Context<ProvideV2Callback>, output: SignedComputationOutputs<ProvideV2Output>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(ProvideV2Output { field_0 }) => field_0,
            Err(_) => return Err(PoolError::AbortedComputation.into()),
        };
        land_order(
            &mut ctx.accounts.pool,
            &mut ctx.accounts.ledger,
            (o.field_0.nonce, o.field_0.ciphertexts),
            (o.field_1.nonce, o.field_1.ciphertexts),
            (o.field_2.nonce, o.field_2.ciphertexts),
            (o.field_3.nonce, o.field_3.ciphertexts),
            o.field_4,
        )
    }


    // ---- curve pools (v4) ----------------------------------------------------------------------

    /// Anyone creates a constant-product pool for a pair at one of the fee tiers, seeding its reserve
    /// from their own wallet with both assets: the ratio sets the initial price. 2 × quote shares are
    /// minted; MIN_LOCKED_SHARES of them belong to nobody, the rest to the creator, who becomes
    /// `lp_authority` and can't take them back before `lock_until` (exit mode included).
    ///
    /// `index` is 0 for a pair and fee's first pool. A later one may replace the slot's live pool only
    /// when that pool is in exit mode or empty (`prev_pool` must then be passed). The new pool still
    /// needs its first `settle_epoch` (the encrypted zero) before it takes orders, like any pool.
    pub fn init_amm_pool(ctx: Context<InitAmmPool>, params: AmmParams, index: u64, base_amount: u64, quote_amount: u64) -> Result<()> {
        params.check()?;
        require_keys_neq!(ctx.accounts.base_mint.key(), ctx.accounts.quote_mint.key(), PoolError::BadParams);
        let base_scale = 10u64.checked_pow(ctx.accounts.base_mint.decimals as u32).ok_or(PoolError::BadParams)?;
        require!(base_amount > 0 && quote_amount > 0, PoolError::ZeroAmount);
        // A ranged pool's opening price comes from its virtual reserves; refused if they don't fit.
        let (price_base, price_quote) = amm_pricing(base_amount, quote_amount, params.price_min, params.price_max, base_scale)?;
        let (total_shares, creator_shares) = amm_init_shares(base_amount, quote_amount, price_base, price_quote)?;
        let price = amm_spot(base_amount, quote_amount, params.price_min, params.price_max, base_scale)?;
        // A price that rounds to zero would value every share at zero and break exit mode.
        require!(price > 0, PoolError::BadPrice);
        {
            let slot = &ctx.accounts.slot;
            let prev = ctx.accounts.prev_pool.as_ref().map(|p| (p.key(), p.exit_mode, p.total_shares));
            amm_slot_allows(slot.current_pool, slot.current_index, index, prev)?;
        }

        for (from, to, amount) in [
            (&ctx.accounts.creator_base, &ctx.accounts.reserve_base, base_amount),
            (&ctx.accounts.creator_quote, &ctx.accounts.reserve_quote, quote_amount),
        ] {
            token::transfer(
                CpiContext::new(
                    ctx.accounts.token_program.key(),
                    Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: ctx.accounts.creator.to_account_info() },
                ),
                amount,
            )?;
        }

        let clock = Clock::get()?;
        let creator = ctx.accounts.creator.key();
        let pool_key = ctx.accounts.pool.key();
        let p = &mut ctx.accounts.pool;
        p.base_mint = ctx.accounts.base_mint.key();
        p.quote_mint = ctx.accounts.quote_mint.key();
        p.base_scale = base_scale;
        p.custody_base = ctx.accounts.custody_base.key();
        p.custody_quote = ctx.accounts.custody_quote.key();
        p.reserve_base = ctx.accounts.reserve_base.key();
        p.reserve_quote = ctx.accounts.reserve_quote.key();
        p.lp_authority = creator;
        p.price_authority = creator;
        p.fee_bps = params.fee_bps;
        p.epoch_slots = params.epoch_slots;
        p.min_orders = 0;
        p.stall_slots = params.stall_slots;
        p.lp_exit_delay_slots = params.lp_exit_delay_slots;
        p.quote_decimals = ctx.accounts.quote_mint.decimals;
        p.quote_scale = 10u64.checked_pow(p.quote_decimals as u32).ok_or(PoolError::BadParams)?;
        p.price_source = PRICE_SOURCE_CURVE | HUB_FLAG;
        p.expected_feed_id[..8].copy_from_slice(&index.to_le_bytes());
        p.expected_feed_id[8..16].copy_from_slice(&params.price_min.to_le_bytes());
        p.expected_feed_id[16..24].copy_from_slice(&params.price_max.to_le_bytes());
        p.price = price;
        p.price_publish_time = clock.unix_timestamp;
        p.total_shares = total_shares;
        p.protocol_shares = creator_shares;
        p.refresh_share_value(base_amount, quote_amount)?;
        p.record_nav(clock.unix_timestamp);
        p.epoch_start_slot = clock.slot;
        p.bump = ctx.bumps.pool;

        let c = &mut ctx.accounts.amm_config;
        c.pool = pool_key;
        c.creator = creator;
        c.index = index;
        c.max_flow_bps = params.max_flow_bps;
        c.lock_until = clock.unix_timestamp.checked_add(params.creator_lock_secs).ok_or(PoolError::Overflow)?;
        c.bump = ctx.bumps.amm_config;

        let slot = &mut ctx.accounts.slot;
        slot.base_mint = ctx.accounts.base_mint.key();
        slot.quote_mint = ctx.accounts.quote_mint.key();
        slot.fee_bps = params.fee_bps;
        slot.current_index = index;
        slot.current_pool = pool_key;
        slot.bump = ctx.bumps.slot;

        emit!(AmmPoolCreated {
            pool: pool_key,
            creator,
            index,
            fee_bps: params.fee_bps,
            base_amount,
            quote_amount,
            shares: total_shares,
            lock_until: c.lock_until,
            price_min: params.price_min,
            price_max: params.price_max,
        });
        Ok(())
    }

    /// Queue an encrypted order (buy_base, amount, min_out) against a curve pool. As `swap`, signed by
    /// the owner or by the delegate within its caps. Priced inside the circuit from the reserves as
    /// they stand (on a curve pool they change only at settle) and the epoch's hidden flow so far.
    pub fn swap_amm(ctx: Context<SwapAmm>, computation_offset: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 3]) -> Result<()> {
        let now = Clock::get()?;
        let pool = &ctx.accounts.pool;
        require!(!pool.exit_mode, PoolError::ExitMode);
        pool.require_legacy()?;
        require!(pool.flow_seeded, PoolError::NotSeeded);
        require!(pool.settle_since == 0 && !pool.closing, PoolError::Settling);
        pool.require_curve_pool()?;
        require_keys_eq!(ctx.accounts.reserve_base.key(), pool.reserve(true), PoolError::WrongAccount);
        require_keys_eq!(ctx.accounts.reserve_quote.key(), pool.reserve(false), PoolError::WrongAccount);
        let (reserve_base, reserve_quote) = (ctx.accounts.reserve_base.amount, ctx.accounts.reserve_quote.amount);
        // The circuit divides by both pricing reserves (> 0, checked). On a ranged pool one real side
        // may be empty at a bound: the circuit's solvency check then refuses swaps that would pass it.
        let (price_min, price_max) = pool.amm_range();
        let (price_base, price_quote) = amm_pricing(reserve_base, reserve_quote, price_min, price_max, pool.base_scale)?;
        let fee_bps = pool.fee_bps as u64;
        let max_flow_bps = ctx.accounts.amm_config.max_flow_bps as u64;
        let open_epoch = pool.epoch + 1;

        let signer = ctx.accounts.payer.key();
        let pool_key = pool.key();
        let l = &mut ctx.accounts.ledger;
        let (max_in_quote, max_in_base) = l.authorize_order(pool_key, signer, order_pubkey, now.unix_timestamp, false)?;
        l.pending_since = now.slot;
        l.swap_epoch = open_epoch;
        let ledger_key = l.key();
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(order_pubkey)
            .plaintext_u128(order_nonce)
            .encrypted_bool(order_cts[0])
            .encrypted_u64(order_cts[1])
            .encrypted_u64(order_cts[2])
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(l.agent_key())
            .packed_account(pool_key, ENC_OFFSET, FLOW_LEN)
            // Pricing reserves, then real ones for solvency: the same for a full-range pool.
            .plaintext_u64(price_quote)
            .plaintext_u64(price_base)
            .plaintext_u64(reserve_quote)
            .plaintext_u64(reserve_base)
            .plaintext_u64(fee_bps)
            .plaintext_u64(max_flow_bps)
            .plaintext_u64(max_in_quote)
            .plaintext_u64(max_in_base)
            .build();
        let pool = &mut ctx.accounts.pool;
        pool.orders_in_epoch += 1;
        pool.swaps_pending += 1;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![SwapAmmV4Callback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(ledger_key), writable(pool_key)])?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "swap_amm_v4")]
    pub fn swap_amm_v4_callback(ctx: Context<SwapAmmV4Callback>, output: SignedComputationOutputs<SwapAmmV4Output>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(SwapAmmV4Output { field_0 }) => field_0,
            Err(_) => return Err(PoolError::AbortedComputation.into()),
        };
        land_order(
            &mut ctx.accounts.pool,
            &mut ctx.accounts.ledger,
            (o.field_0.nonce, o.field_0.ciphertexts),
            (o.field_1.nonce, o.field_1.ciphertexts),
            (o.field_2.nonce, o.field_2.ciphertexts),
            (o.field_3.nonce, o.field_3.ciphertexts),
            o.field_4,
        )
    }

    /// Queue an encrypted two-sided liquidity order (add, quote, base, shares) on a curve pool: add
    /// mints at the reserve ratio and takes only what the mint needs; remove pays both assets pro
    /// rata. Signed by the owner, or by a delegate allowed to provide. Nothing moves until settle.
    pub fn provide_amm(ctx: Context<ProvideAmm>, computation_offset: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 4]) -> Result<()> {
        let now = Clock::get()?;
        let pool = &ctx.accounts.pool;
        require!(!pool.exit_mode, PoolError::ExitMode);
        pool.require_legacy()?;
        require!(pool.flow_seeded, PoolError::NotSeeded);
        require!(pool.settle_since == 0 && !pool.closing, PoolError::Settling);
        pool.require_curve_pool()?;
        require_keys_eq!(ctx.accounts.reserve_base.key(), pool.reserve(true), PoolError::WrongAccount);
        require_keys_eq!(ctx.accounts.reserve_quote.key(), pool.reserve(false), PoolError::WrongAccount);
        let (reserve_base, reserve_quote) = (ctx.accounts.reserve_base.amount, ctx.accounts.reserve_quote.amount);
        let total_shares = pool.total_shares;
        require!(reserve_base > 0 && reserve_quote > 0 && total_shares > 0, PoolError::NoReserve);
        let open_epoch = pool.epoch + 1;

        let signer = ctx.accounts.payer.key();
        let pool_key = pool.key();
        let l = &mut ctx.accounts.ledger;
        let (max_in_quote, max_in_base) = l.authorize_order(pool_key, signer, order_pubkey, now.unix_timestamp, true)?;
        l.pending_since = now.slot;
        l.swap_epoch = open_epoch;
        let ledger_key = l.key();
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(order_pubkey)
            .plaintext_u128(order_nonce)
            .encrypted_bool(order_cts[0])
            .encrypted_u64(order_cts[1])
            .encrypted_u64(order_cts[2])
            .encrypted_u64(order_cts[3])
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(l.agent_key())
            .packed_account(pool_key, ENC_OFFSET, FLOW_LEN)
            .plaintext_u64(reserve_quote)
            .plaintext_u64(reserve_base)
            .plaintext_u64(total_shares)
            .plaintext_u64(max_in_quote)
            .plaintext_u64(max_in_base)
            .build();
        let pool = &mut ctx.accounts.pool;
        pool.orders_in_epoch += 1;
        pool.swaps_pending += 1;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![ProvideAmmV4Callback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(ledger_key), writable(pool_key)])?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "provide_amm_v4")]
    pub fn provide_amm_v4_callback(ctx: Context<ProvideAmmV4Callback>, output: SignedComputationOutputs<ProvideAmmV4Output>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(ProvideAmmV4Output { field_0 }) => field_0,
            Err(_) => return Err(PoolError::AbortedComputation.into()),
        };
        land_order(
            &mut ctx.accounts.pool,
            &mut ctx.accounts.ledger,
            (o.field_0.nonce, o.field_0.ciphertexts),
            (o.field_1.nonce, o.field_1.ciphertexts),
            (o.field_2.nonce, o.field_2.ciphertexts),
            (o.field_3.nonce, o.field_3.ciphertexts),
            o.field_4,
        )
    }

    /// The creator takes `shares` of their liquidity back, never before `lock_until`, **in exit mode
    /// too**: a creator could force exit mode (a request they make unservable, then a quiet stall
    /// period), and the lock must not end early because of it. Normally only between epochs, paid
    /// pro rata in both assets. In exit mode only after the owners' window, at the frozen exit value
    /// per share, exactly as users' `exit_redeem`. The locked MIN_LOCKED_SHARES are not the creator's.
    pub fn remove_amm_creator_liquidity(ctx: Context<AmmCreatorLiquidity>, shares: u64) -> Result<()> {
        require!(shares > 0, PoolError::ZeroAmount);
        let now = Clock::get()?;
        let (rb, rq) = {
            let a = &ctx.accounts;
            a.pool.require_curve_pool()?;
            require!(now.unix_timestamp >= a.amm_config.lock_until, PoolError::Locked);
            require!(shares <= a.pool.protocol_shares, PoolError::NotEnoughShares);
            require_keys_eq!(a.reserve_base.key(), a.pool.reserve(true), PoolError::WrongAccount);
            require_keys_eq!(a.reserve_quote.key(), a.pool.reserve(false), PoolError::WrongAccount);
            (a.reserve_base.amount, a.reserve_quote.amount)
        };
        let (pay_quote, pay_base, exit_value) = if ctx.accounts.pool.exit_mode {
            let p = &mut ctx.accounts.pool;
            require!(now.slot >= p.exit_mode_slot.saturating_add(p.lp_exit_delay_slots), PoolError::LpExitTooEarly);
            p.freeze_exit_nav(rb, rq)?;
            let value = value_of_shares(shares, p.exit_total_shares, p.exit_reserve_value)?;
            let (q, b) = p.split_value(value, false, rq, rb)?;
            (q, b, Some(value))
        } else {
            let p = &ctx.accounts.pool;
            require!(p.between_epochs(), PoolError::EpochOpen);
            let (q, b) = amm_pro_rata(shares, p.total_shares, rq, rb)?;
            (q, b, None)
        };
        let signer = ctx.accounts.pool.signer();
        let seeds = signer.seeds();
        for (from, to, amount) in [
            (&ctx.accounts.reserve_quote, &ctx.accounts.lp_quote, pay_quote),
            (&ctx.accounts.reserve_base, &ctx.accounts.lp_base, pay_base),
        ] {
            if amount == 0 {
                continue;
            }
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: ctx.accounts.pool.to_account_info() },
                    &[&seeds],
                ),
                amount,
            )?;
        }
        let p = &mut ctx.accounts.pool;
        p.protocol_shares -= shares;
        p.total_shares = p.total_shares.checked_sub(shares).ok_or(PoolError::Overflow)?;
        if let Some(value) = exit_value {
            p.exit_total_shares = p.exit_total_shares.saturating_sub(shares);
            p.exit_reserve_value = p.exit_reserve_value.saturating_sub(value);
        } else {
            p.refresh_share_value(rb - pay_base, rq - pay_quote)?;
        }
        emit!(AmmCreatorRemoved { pool: p.key(), shares, quote: pay_quote, base: pay_base });
        Ok(())
    }

    // ---- settle --------------------------------------------------------------------------------

    /// Permissionless. Allowed once the epoch is `epoch_slots` old, holds at least
    /// max(min_orders, 1) orders, and every queued swap has landed; or once, to seed the encrypted
    /// zero (the pool's first call). Swaps are refused while a settle is in flight, so none can be
    /// lost when settle resets the accumulator.
    pub fn settle_epoch(ctx: Context<SettleEpoch>, computation_offset: u64) -> Result<()> {
        // A pool with perps reveals its book at every settle: `settle_perp_epoch`.
        require!(perps::read_book(&ctx.accounts.perp_book)?.is_none(), PoolError::UsePerpSettle);
        let pool = &mut ctx.accounts.pool;
        let Some(fresh) = start_settle(pool)? else { return Ok(()) };
        let pool_key = pool.key();
        let (cb, cq, rb, rq) = (pool.custody(true), pool.custody(false), pool.reserve(true), pool.reserve(false));
        let hub = pool.hub_callback_account();
        let args = ArgBuilder::new().packed_account(pool_key, ENC_OFFSET, FLOW_LEN).plaintext_bool(fresh).build();
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![SettleEpochV2Callback::callback_ix(
                computation_offset,
                &ctx.accounts.mxe_account,
                &[writable(pool_key), writable(cb), writable(cq), writable(rb), writable(rq), readonly(token::ID), hub],
            )?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "settle_epoch_v2")]
    pub fn settle_epoch_v2_callback(ctx: Context<SettleEpochV2Callback>, output: SignedComputationOutputs<SettleEpochV2Output>) -> Result<()> {
        let Some(raw) = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)? else {
            return land_failed_settle(&mut ctx.accounts.pool, &mut ctx.accounts.hub);
        };
        let SettleEpochV2Output { field_0: o } = AnchorDeserialize::try_from_slice(&raw)?;
        if !hub_answered(&ctx.accounts.pool, &mut ctx.accounts.hub)? || ctx.accounts.pool.exit_mode {
            return Ok(());
        }
        let net = SettledNet { quote_net_in: o.field_1, quote_amount: o.field_2, base_net_in: o.field_3, base_amount: o.field_4, shares_net_minted: o.field_5, shares_amount: o.field_6 };
        let a = ctx.accounts;
        let (rb, rq) = move_settled_net(&a.pool, &a.hub, &a.token_program, &a.custody_base, &a.custody_quote, &mut a.reserve_base, &mut a.reserve_quote, &net)?;
        finish_settle(&mut a.pool, &net, (o.field_0.nonce, o.field_0.ciphertexts), rb, rq, 0)
    }

    // ---- perps (perps.rs) --- ------------------------------------------------------------------

    /// `lp_authority` turns perps on for an oracle pool, for good. The reserve then backs every position,
    /// so its LPs carry traders' profit and loss. Only between epochs, with nothing in flight. Raises the
    /// pool's exit periods to at least a day (`MIN_STALL_SLOTS`).
    pub fn init_perps(ctx: Context<InitPerps>, params: PerpParams, keeper: Pubkey, keeper_x25519: [u8; 32]) -> Result<()> {
        params.check()?;
        let pool = &ctx.accounts.pool;
        pool.require_oracle_pool()?;
        require!(pool.on_hub(), PoolError::NotOnHub); // Margin comes from hub balances.
        require!(!pool.exit_mode, PoolError::ExitMode);
        require!(pool.flow_seeded, PoolError::NotSeeded);
        require!(pool.between_epochs() && !pool.closing, PoolError::EpochOpen);
        // Sizes are 1e-9 coins, so market 0's are also amounts of the reserve.
        require!(pool.base_scale as u128 == perps::SIZE_SCALE, PoolError::BadParams);
        let feeds = params.markets.map(|m| m.feed_id);
        require!(feeds[0] == pool.expected_feed_id, PoolError::FeedMismatch);
        require!(
            pool.source() == PRICE_SOURCE_STUB || (feeds[1..] == perps::PINNED_FEEDS && !perps::PINNED_FEEDS.contains(&feeds[0])),
            PoolError::FeedMismatch
        );
        require!(keeper != Pubkey::default() && keeper_x25519 != [0; 32], PoolError::BadKeeper);
        let b = &mut ctx.accounts.perp_book;
        b.pool = pool.key();
        b.params = params;
        b.keeper = keeper;
        b.keeper_x25519 = keeper_x25519;
        b.bump = ctx.bumps.perp_book;
        let now = Clock::get()?.unix_timestamp;
        b.accrued_at = now;
        // Users who are already LPs didn't sign up to back leverage: they get time to leave first.
        b.starts_at = if pool.total_shares > pool.protocol_shares { now.saturating_add(perps::START_NOTICE_SECS) } else { now };
        b.refresh(ctx.accounts.reserve_quote.amount, ctx.accounts.reserve_base.amount, now);
        perps::raise_exit_periods(&mut ctx.accounts.pool);
        Ok(())
    }

    /// Market 1's or 2's price, as `refresh_price` does the pool's own (market 0): permissionless, pinned
    /// feed, fully verified, fresh, and never older than the one stored. A wide confidence is stored too:
    /// trades then refuse it, but liquidations must not stop because one market is volatile. Market 0 here
    /// only serves liquidations (`PerpBook::prices`).
    pub fn refresh_perp_price(ctx: Context<RefreshPerpPrice>, market: u8) -> Result<()> {
        let pool = &ctx.accounts.pool;
        let i = market as usize;
        require!(i < perps::MARKETS, PoolError::BadMarket);
        require!(!pool.exit_mode, PoolError::ExitMode);
        require!(pool.source() == PRICE_SOURCE_PYTH_PULL, PoolError::WrongPriceSource);
        let b = &mut ctx.accounts.perp_book;
        let m = b.params.markets[i];
        let o = read_pyth_pull(&ctx.accounts.price_update, &m.feed_id, pool.quote_decimals)?;
        require!(price_is_fresh(Clock::get()?.unix_timestamp, o.publish_time, b.params.max_price_age_secs), PoolError::StalePrice);
        require!(o.publish_time >= b.prices[i].publish_time, PoolError::PriceRegressed);
        b.prices[i] = PerpPrice { price: o.price, conf_bps: o.conf_bps, publish_time: o.publish_time };
        Ok(())
    }

    /// Localnet-only stand-in for the oracle, as `set_price`.
    #[cfg(feature = "localnet")]
    pub fn set_perp_price(ctx: Context<SetPerpPrice>, market: u8, price: u64, conf_bps: u16) -> Result<()> {
        let i = market as usize;
        require!(i > 0 && i < perps::MARKETS, PoolError::BadMarket);
        require!(price > 0, PoolError::BadPrice);
        require!(!ctx.accounts.pool.exit_mode, PoolError::ExitMode);
        require!(ctx.accounts.pool.source() == PRICE_SOURCE_STUB, PoolError::WrongPriceSource);
        ctx.accounts.perp_book.prices[i] = PerpPrice { price, conf_bps, publish_time: Clock::get()?.unix_timestamp };
        Ok(())
    }

    /// Name a new keeper. It takes over once `KEEPER_DELAY_SECS` have passed and anyone calls
    /// `apply_keeper`: the keeper can read positions, so owners get time to close first.
    pub fn set_keeper(ctx: Context<ManagePerps>, keeper: Pubkey, keeper_x25519: [u8; 32]) -> Result<()> {
        require!(keeper != Pubkey::default() && keeper_x25519 != [0; 32], PoolError::BadKeeper);
        let b = &mut ctx.accounts.perp_book;
        b.next_keeper = keeper;
        b.next_keeper_x25519 = keeper_x25519;
        b.next_keeper_at = Clock::get()?.unix_timestamp.saturating_add(perps::KEEPER_DELAY_SECS);
        Ok(())
    }

    /// Permissionless, once the wait is over. The new keeper can read a position after the next order or
    /// liquidation check on it.
    pub fn apply_keeper(ctx: Context<ApplyKeeper>) -> Result<()> {
        let b = &mut ctx.accounts.perp_book;
        require!(b.next_keeper_at != 0 && Clock::get()?.unix_timestamp >= b.next_keeper_at, PoolError::KeeperNotReady);
        b.keeper = b.next_keeper;
        b.keeper_x25519 = b.next_keeper_x25519;
        b.next_keeper = Pubkey::default();
        b.next_keeper_x25519 = [0; 32];
        b.next_keeper_at = 0;
        Ok(())
    }

    /// Stop or resume new positions, at once. Everything that lets a trader out goes on, so this can't trap
    /// anyone. For an oracle gone wrong, a cluster falling behind, or a bug.
    pub fn set_perps_paused(ctx: Context<ManagePerps>, paused: bool) -> Result<()> {
        ctx.accounts.perp_book.paused = paused;
        Ok(())
    }

    /// Announce new parameters: public at once, in force when `PARAMS_DELAY_SECS` have passed and anyone
    /// calls `apply_perp_params`. Another call replaces the change waiting and restarts the clock.
    pub fn set_perp_params(ctx: Context<ManagePerps>, params: PerpParams) -> Result<()> {
        let b = &mut ctx.accounts.perp_book;
        b.params.check_change(&params)?;
        b.next_params = params;
        b.next_params_at = Clock::get()?.unix_timestamp.saturating_add(perps::PARAMS_DELAY_SECS);
        Ok(())
    }

    /// Permissionless, once the wait is over. Inside an epoch the limits stay as its settle set them: the
    /// revealed book isn't the live one then. Not in exit mode, where what a position pays is frozen.
    pub fn apply_perp_params(ctx: Context<ApplyPerpParams>) -> Result<()> {
        let a = ctx.accounts;
        require!(!a.pool.exit_mode, PoolError::ExitMode);
        let now = Clock::get()?.unix_timestamp;
        a.perp_book.apply_params(now)?;
        if a.pool.between_epochs() {
            a.perp_book.refresh(a.reserve_quote.amount, a.reserve_base.amount, now);
        }
        Ok(())
    }

    /// An account for one isolated position. Up to `PERP_SLOTS` per owner; any slot can hold any market.
    pub fn init_perp_ledger(ctx: Context<InitPerpLedger>, slot: u8) -> Result<()> {
        require!(slot < perps::PERP_SLOTS, PoolError::BadParams);
        let pl = &mut ctx.accounts.perp_ledger;
        pl.pool = ctx.accounts.pool.key();
        pl.owner = ctx.accounts.owner.key();
        pl.holder = ctx.accounts.holder.key();
        pl.slot = slot;
        pl.bump = ctx.bumps.perp_ledger;
        Ok(())
    }

    /// Queue an encrypted perps order (kind, market, is_long, size, collateral): open, close, or add
    /// collateral, sealed to the owner's own key. The owner only. What it does, and in which market, stays
    /// hidden; a refusal changes nothing and shows only in the owner's openings. Needs a fresh price in
    /// every market.
    ///
    /// While a balance is settling in another pool, only a close can go through. It is then recognisable as
    /// one, and pays into the position's account, for `collect`.
    pub fn perp(ctx: Context<Perp>, computation_offset: u64, order_nonce: u128, order_cts: [[u8; 32]; 5]) -> Result<()> {
        let args = perps::start_perp(ctx.accounts, order_nonce, &order_cts)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [
            writable(a.hub.key()),
            writable(a.holder.key()),
            writable(a.balance_quote.key()),
            writable(a.balance_base.key()),
            writable(a.pool.key()),
            writable(a.perp_ledger.key()),
            writable(a.perp_book.key()),
        ];
        let callback = PerpV5Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "perp_v5")]
    pub fn perp_v5_callback(ctx: Context<PerpV5Callback>, output: SignedComputationOutputs<PerpV5Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        perps::finish_perp(ctx.accounts, raw.as_deref())
    }

    /// Check a position at the oracle mid and close it if it is underwater. The keeper calls it when its
    /// own copy says so; anyone may, as a backstop, once per `liq_cooldown_slots`. A healthy position is
    /// left as it was. What is left for the owner waits in the position's account, for `collect`. Queued
    /// ahead of everything else on the pool: every other computation here has priority 0, fixed, so no
    /// trader can outbid a liquidation.
    pub fn liquidate(ctx: Context<Liquidate>, computation_offset: u64) -> Result<()> {
        let args = perps::start_liquidation(ctx.accounts)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [writable(a.hub.key()), writable(a.pool.key()), writable(a.perp_ledger.key()), writable(a.perp_book.key())];
        let callback = LiquidateV5Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 1, 0)
    }

    #[arcium_callback(encrypted_ix = "liquidate_v5")]
    pub fn liquidate_v5_callback(ctx: Context<LiquidateV5Callback>, output: SignedComputationOutputs<LiquidateV5Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        perps::finish_liquidation(ctx.accounts, raw.as_deref())
    }

    /// Move a payout, left in a position's account by a liquidation or a close, to its owner's balances. By
    /// the owner or the keeper, once the payout's epoch has settled. The amount stays hidden.
    pub fn collect(ctx: Context<Collect>, computation_offset: u64) -> Result<()> {
        let args = perps::start_collect(ctx.accounts)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [writable(a.hub.key()), writable(a.holder.key()), writable(a.balance_quote.key()), writable(a.balance_base.key()), writable(a.perp_ledger.key())];
        let callback = CollectV5Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "collect_v5")]
    pub fn collect_v5_callback(ctx: Context<CollectV5Callback>, output: SignedComputationOutputs<CollectV5Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        perps::finish_collect(ctx.accounts, raw.as_deref())
    }

    /// `settle_epoch` for a pool with perps: the same net, plus every market's total open interest, which
    /// sets the LPs' share value, the borrow rate and the next epoch's limits.
    pub fn settle_perp_epoch(ctx: Context<SettlePerpEpoch>, computation_offset: u64) -> Result<()> {
        let a = ctx.accounts;
        // `init_perps` needed a seeded flow, so there is never a first settle here.
        if start_settle(&mut a.pool)?.is_none() {
            return Ok(());
        }
        let (pool_key, book_key) = (a.pool.key(), a.perp_book.key());
        let args = ArgBuilder::new()
            .packed_account(pool_key, ENC_OFFSET, FLOW_LEN)
            .plaintext_bool(false)
            .packed_account(book_key, ENC_OFFSET, 16 + 32 * 6)
            .plaintext_bool(!a.perp_book.seeded)
            .build();
        let p = &a.pool;
        let written = [
            writable(pool_key),
            writable(book_key),
            writable(p.custody(true)),
            writable(p.custody(false)),
            writable(p.reserve(true)),
            writable(p.reserve(false)),
            readonly(token::ID),
            p.hub_callback_account(),
        ];
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let callback = SettleEpochV3Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "settle_epoch_v3")]
    pub fn settle_epoch_v3_callback(ctx: Context<SettleEpochV3Callback>, output: SignedComputationOutputs<SettleEpochV3Output>) -> Result<()> {
        let Some(raw) = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)? else {
            return land_failed_settle(&mut ctx.accounts.pool, &mut ctx.accounts.hub);
        };
        let SettleEpochV3Output { field_0: o } = AnchorDeserialize::try_from_slice(&raw)?;
        let a = ctx.accounts;
        require_keys_eq!(a.perp_book.pool, a.pool.key(), PoolError::WrongAccount);
        if !hub_answered(&a.pool, &mut a.hub)? || a.pool.exit_mode {
            return Ok(());
        }
        let net = SettledNet { quote_net_in: o.field_1, quote_amount: o.field_2, base_net_in: o.field_3, base_amount: o.field_4, shares_net_minted: o.field_5, shares_amount: o.field_6 };
        let (rb, rq) = move_settled_net(&a.pool, &a.hub, &a.token_program, &a.custody_base, &a.custody_quote, &mut a.reserve_base, &mut a.reserve_quote, &net)?;
        let owed = a.perp_book.land_settle(&a.pool, &o.field_7, rq, rb, Clock::get()?.unix_timestamp);
        finish_settle(&mut a.pool, &net, (o.field_0.nonce, o.field_0.ciphertexts), rb, rq, owed)
    }

    /// Exit mode: the owner opens one position's commitment and is paid what closing it is worth at the
    /// frozen prices, from the reserve. LP redemptions keep back what the revealed positions are owed.
    pub fn exit_perp(ctx: Context<ExitPerp>, position: Position, salt: u128) -> Result<()> {
        ctx.accounts.close(&position, salt)
    }

    /// Pool or hub exit mode: the owner opens a payout nobody collected, and is paid it from where its
    /// tokens are: the hub once its epoch settled, else the reserve.
    pub fn exit_payout(ctx: Context<ExitPayout>, quote: u64, base: u64, salt: u128) -> Result<()> {
        ctx.accounts.pay(quote, base, salt)
    }

    // ---- withdraw ------------------------------------------------------------------------------

    /// The owner asks to take `amount` of custody out to `destination` (a token account the owner
    /// controls). Refused until the epoch of the owner's last swap or liquidity move has settled:
    /// until then custody may not yet hold what the order credited.
    pub fn withdraw(ctx: Context<Withdraw>, computation_offset: u64, is_base: bool, amount: u64) -> Result<()> {
        require!(amount > 0, PoolError::ZeroAmount);
        let pool = &ctx.accounts.pool;
        require!(!pool.exit_mode, PoolError::ExitMode);
        let mint = if is_base { pool.base_mint } else { pool.quote_mint };
        require_keys_eq!(ctx.accounts.destination.mint, mint, PoolError::WrongAccount);
        let epoch = pool.epoch;
        let pool_key = pool.key();
        let custody = pool.legacy_custody(pool_key, is_base);
        let destination = ctx.accounts.destination.key();
        let l = &mut ctx.accounts.ledger;
        require!(l.funded, PoolError::NotFunded);
        require!(l.pending_since == 0, PoolError::Pending);
        require!(!l.exited, PoolError::AlreadyExited);
        require!(l.swap_epoch <= epoch, PoolError::Unsettled);
        l.pending_since = Clock::get()?.slot;
        l.pending_withdraw_base = is_base;
        l.pending_withdraw = amount;
        l.pending_withdraw_to = destination;
        let ledger_key = l.key();
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(l.agent_key())
            .plaintext_bool(is_base)
            .plaintext_u64(amount)
            .build();
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![WithdrawV2Callback::callback_ix(
                computation_offset,
                &ctx.accounts.mxe_account,
                &[writable(ledger_key), writable(pool_key), writable(custody), writable(destination), readonly(token::ID)],
            )?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "withdraw_v2")]
    pub fn withdraw_v2_callback(ctx: Context<WithdrawV2Callback>, output: SignedComputationOutputs<WithdrawV2Output>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(WithdrawV2Output { field_0 }) => field_0,
            Err(_) => return Err(PoolError::AbortedComputation.into()),
        };
        if ctx.accounts.pool.exit_mode {
            return Ok(());
        }
        let (is_base, amount) = {
            let l = &ctx.accounts.ledger;
            let p = &ctx.accounts.pool;
            require_keys_eq!(l.pool, p.key(), PoolError::WrongAccount);
            require_keys_eq!(ctx.accounts.custody.key(), p.legacy_custody(p.key(), l.pending_withdraw_base), PoolError::WrongAccount);
            require_keys_eq!(ctx.accounts.destination.key(), l.pending_withdraw_to, PoolError::WrongAccount);
            (l.pending_withdraw_base, l.pending_withdraw)
        };
        let ok = o.field_4;
        if ok {
            let signer = ctx.accounts.pool.signer();
            let seeds = signer.seeds();
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.custody.to_account_info(),
                        to: ctx.accounts.destination.to_account_info(),
                        authority: ctx.accounts.pool.to_account_info(),
                    },
                    &[&seeds],
                ),
                amount,
            )?;
        }
        ctx.accounts.pool.last_callback_slot = Clock::get()?.slot;
        let l = &mut ctx.accounts.ledger;
        l.store(o.field_0.nonce, o.field_0.ciphertexts, (o.field_1.nonce, o.field_1.ciphertexts), (o.field_2.nonce, o.field_2.ciphertexts), o.field_3);
        emit!(Withdrawn { ledger: l.key(), ok, is_base, amount });
        l.clear_pending();
        Ok(())
    }

    // ---- escape hatch --------------------------------------------------------------------------

    /// Anyone may call this once a request has waited `stall_slots` with no callback of any kind
    /// landing since it was queued: a ledger's pending request, or the pool's pending settle. One-way.
    pub fn enter_exit_mode(ctx: Context<EnterExitMode>) -> Result<()> {
        let now = Clock::get()?.slot;
        let pool = &mut ctx.accounts.pool;
        pool.require_legacy()?; // `exit_pool` is a hub pool's.
        require!(!pool.exit_mode, PoolError::ExitMode);
        let since = match &ctx.accounts.ledger {
            Some(l) => {
                require_keys_eq!(l.pool, pool.key(), PoolError::WrongAccount);
                l.pending_since
            }
            None => pool.settle_stalled(now)?,
        };
        hub::stalled(since, now, pool.stall_slots, pool.last_callback_slot)?;
        pool.exit_mode = true;
        pool.exit_mode_slot = now;
        // Shares are redeemed at this price once the owners' exit window is over (see exit_redeem).
        pool.exit_price = pool.price;
        let overdue = now >= since.saturating_add(pool.stall_slots.saturating_mul(2));
        perps::freeze(&ctx.accounts.perp_book, pool, Clock::get()?.unix_timestamp, overdue)?;
        emit!(ExitModeEntered { slot: now });
        Ok(())
    }

    /// The owner opens their last commitment and is paid its custody part, plus any public pending
    /// deposit. Paid from custody first, then from the reserve: an epoch that never settled may have
    /// credited users with tokens still sitting in the reserve. The shares in the opening are
    /// recorded, to be redeemed with `exit_redeem` once the exit window is over.
    pub fn exit_withdraw(ctx: Context<ExitWithdraw>, quote: u64, base: u64, shares: u64, salt: u128) -> Result<()> {
        require!(ctx.accounts.pool.exit_mode, PoolError::NotExitMode);
        let (pay_quote, pay_base, owed_shares) = {
            let l = &ctx.accounts.ledger;
            require!(!l.exited, PoolError::AlreadyExited);
            let (q, b, h) = if l.funded {
                require!(commitment(quote, base, shares, salt) == l.commitment, PoolError::BadOpening);
                (quote, base, shares)
            } else {
                (0, 0, 0)
            };
            (q.checked_add(l.pending_quote).ok_or(PoolError::Overflow)?, b.checked_add(l.pending_base).ok_or(PoolError::Overflow)?, h)
        };
        ctx.accounts.ledger.exited = true;
        ctx.accounts.ledger.exit_shares = owed_shares;
        ctx.accounts.pay(false, pay_quote)?;
        ctx.accounts.pay(true, pay_base)?;
        emit!(Exited { ledger: ctx.accounts.ledger.key(), quote: pay_quote, base: pay_base, shares: owed_shares });
        Ok(())
    }

    /// After the owners' exit window (`lp_exit_delay_slots`), an exited owner redeems the shares their
    /// opening showed, at the value per share frozen at the first redemption (the reserve as it then
    /// stood, at the price stored when exit mode began). Paid from the reserve only, never from
    /// custody, which backs other owners' custody claims: in `prefer_base` first, the rest in the
    /// other asset at that price. Whatever the reserve can't cover is lost to the last redeemers.
    pub fn exit_redeem(ctx: Context<ExitWithdraw>, prefer_base: bool) -> Result<()> {
        require!(ctx.accounts.pool.exit_mode, PoolError::NotExitMode);
        ctx.accounts.pool.require_legacy()?;
        let shares = ctx.accounts.ledger.exit_shares;
        require!(shares > 0, PoolError::NothingToRedeem);
        let (rb, rq) = {
            let p = &ctx.accounts.pool;
            require_keys_eq!(ctx.accounts.reserve_base.key(), p.reserve(true), PoolError::WrongAccount);
            require_keys_eq!(ctx.accounts.reserve_quote.key(), p.reserve(false), PoolError::WrongAccount);
            require!(Clock::get()?.slot >= p.exit_mode_slot.saturating_add(p.lp_exit_delay_slots), PoolError::LpExitTooEarly);
            (ctx.accounts.reserve_base.amount, ctx.accounts.reserve_quote.amount)
        };
        // Open perp positions come before shares: what they are owed is neither valued nor paid out here.
        let perps = perps::exit_valued(&ctx.accounts.perp_book, &mut ctx.accounts.pool, rb, rq, Clock::get()?.slot)?;
        let (pay_quote, pay_base, value) = {
            let p = &ctx.accounts.pool;
            let value = value_of_shares(shares, p.exit_total_shares, p.exit_reserve_value)?;
            let (q, b) = p.split_value(value, prefer_base, perps.free(false, rq), perps.free(true, rb))?;
            (q, b, value)
        };
        ctx.accounts.ledger.exit_shares = 0;
        ctx.accounts.pay_reserve(false, pay_quote)?;
        ctx.accounts.pay_reserve(true, pay_base)?;
        let p = &mut ctx.accounts.pool;
        p.exit_total_shares = p.exit_total_shares.saturating_sub(shares);
        p.exit_reserve_value = p.exit_reserve_value.saturating_sub(value);
        p.total_shares = p.total_shares.saturating_sub(shares);
        emit!(Redeemed { ledger: ctx.accounts.ledger.key(), shares, quote: pay_quote, base: pay_base });
        Ok(())
    }

    // ---- the hub (v5, hub.rs) ------------------------------------------------------------------

    /// Once per program. Permissionless: it holds no authority and takes no parameters.
    pub fn init_hub(ctx: Context<InitHub>) -> Result<()> {
        ctx.accounts.hub.bump = ctx.bumps.hub;
        Ok(())
    }

    /// The hub's token account for a mint, on its first use. Permissionless.
    pub fn init_hub_custody(_ctx: Context<InitHubCustody>) -> Result<()> {
        Ok(())
    }

    pub fn init_holder(ctx: Context<InitHolder>, x25519: [u8; 32]) -> Result<()> {
        require!(x25519 != [0; 32], PoolError::WrongKey);
        let h = &mut ctx.accounts.holder;
        h.owner = ctx.accounts.owner.key();
        h.x25519 = x25519;
        h.bump = ctx.bumps.holder;
        Ok(())
    }

    pub fn init_balance(ctx: Context<InitBalance>) -> Result<()> {
        let b = &mut ctx.accounts.balance;
        b.owner = ctx.accounts.owner.key();
        b.mint = ctx.accounts.mint.key();
        b.bump = ctx.bumps.balance;
        Ok(())
    }

    pub fn init_lp_position(ctx: Context<InitLpPosition>) -> Result<()> {
        let l = &mut ctx.accounts.lp_position;
        l.owner = ctx.accounts.owner.key();
        l.pool = ctx.accounts.pool.key();
        l.bump = ctx.bumps.lp_position;
        Ok(())
    }

    /// Name the agent's key and what it may do: which pools, how much of which mints per order, how many
    /// orders a day, and whether it may move liquidity. It can never withdraw.
    pub fn set_holder_delegate(ctx: Context<OwnerHolder>, delegate: Pubkey, delegate_x25519: [u8; 32], limits: DelegateLimits) -> Result<()> {
        require_keys_neq!(delegate, ctx.accounts.owner.key(), PoolError::BadDelegate);
        require!(delegate != Pubkey::default() && delegate_x25519 != [0; 32] && limits.max_trades_per_day > 0, PoolError::BadDelegate);
        let h = &mut ctx.accounts.holder;
        h.delegate = delegate;
        h.delegate_x25519 = delegate_x25519;
        h.limits = limits;
        Ok(())
    }

    pub fn revoke_holder_delegate(ctx: Context<OwnerHolder>) -> Result<()> {
        let h = &mut ctx.accounts.holder;
        h.delegate = Pubkey::default();
        h.delegate_x25519 = [0; 32];
        h.limits = DelegateLimits::default();
        Ok(())
    }

    /// Shield: the tokens move into the hub now, the encrypted credit lands at the callback.
    pub fn hub_deposit(ctx: Context<HubDeposit>, computation_offset: u64, amount: u64) -> Result<()> {
        let args = hub::start_deposit(ctx.accounts, amount)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let callback = DepositV5Callback::callback_ix(computation_offset, &a.mxe_account, &[writable(a.hub.key()), writable(a.holder.key()), writable(a.balance.key())])?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "deposit_v5")]
    pub fn deposit_v5_callback(ctx: Context<DepositV5Callback>, output: SignedComputationOutputs<DepositV5Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        hub::finish_deposit(ctx.accounts, raw.as_deref())
    }

    /// Unshield to a token account the owner controls. Refused until the balance's last epoch has settled.
    /// If the destination can't take the tokens when the result lands, they wait in `claim`.
    pub fn hub_withdraw(ctx: Context<HubWithdraw>, computation_offset: u64, amount: u64) -> Result<()> {
        let args = hub::start_withdraw(ctx.accounts, amount)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [writable(a.hub.key()), writable(a.holder.key()), writable(a.balance.key()), writable(a.custody.key()), writable(a.destination.key()), readonly(token::ID)];
        let callback = WithdrawV5Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "withdraw_v5")]
    pub fn withdraw_v5_callback(ctx: Context<WithdrawV5Callback>, output: SignedComputationOutputs<WithdrawV5Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        hub::finish_withdraw(ctx.accounts, raw.as_deref())
    }

    /// Pay out a withdrawal whose destination couldn't take it.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        hub::pay_claim(ctx.accounts)
    }

    // ---- private transfers (notes.rs) ----------------------------------------------------------

    /// Send privately: an encrypted (amount, to, secret, from) debits the owner's settled balance and leaves a
    /// note. The recipient is named only inside it. `memo` is how they find it.
    pub fn hub_send(ctx: Context<HubSend>, computation_offset: u64, id: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 5], memo: [[u8; 32]; 2]) -> Result<()> {
        let args = notes::start_send(ctx.accounts, id, ctx.bumps.note, order_pubkey, order_nonce, &order_cts, memo)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [writable(a.hub.key()), writable(a.holder.key()), writable(a.balance.key()), writable(a.note.key())];
        let callback = SendV6Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "send_v6")]
    pub fn send_v6_callback(ctx: Context<SendV6Callback>, output: SignedComputationOutputs<SendV6Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        notes::finish_send(ctx.accounts, raw.as_deref())
    }

    /// Claim one of the eight notes passed as remaining accounts: an encrypted (index, from) says which.
    pub fn hub_claim_note<'info>(ctx: Context<'info, HubClaimNote<'info>>, computation_offset: u64, tag: [u8; 32], order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 2]) -> Result<()> {
        let args = notes::start_claim(ctx.accounts, ctx.remaining_accounts, ctx.bumps.spent, tag, order_pubkey, order_nonce, &order_cts)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [writable(a.hub.key()), writable(a.holder.key()), writable(a.balance.key()), writable(a.spent.key())];
        let callback = ClaimV6Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "claim_v6")]
    pub fn claim_v6_callback(ctx: Context<ClaimV6Callback>, output: SignedComputationOutputs<ClaimV6Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        notes::finish_claim(ctx.accounts, raw.as_deref())
    }

    /// The rent of a note whose computation failed goes back to its sender.
    pub fn close_unlanded_note(ctx: Context<CloseUnlandedNote>) -> Result<()> {
        notes::close_unlanded(ctx.accounts)
    }

    /// Hub exit mode: a note's recipient opens it and is paid.
    pub fn exit_note(ctx: Context<ExitNote>, tag: [u8; 32], amount: u64, secret: u128) -> Result<()> {
        notes::exit(ctx.accounts, ctx.bumps.spent, tag, amount, secret)
    }

    /// `swap` on hub balances: an encrypted (buy_base, amount) at an oracle pool's price.
    pub fn hub_swap(ctx: Context<HubSwap>, computation_offset: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 2]) -> Result<()> {
        let args = hub::start_swap(ctx.accounts, order_pubkey, order_nonce, &order_cts)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [writable(a.hub.key()), writable(a.holder.key()), writable(a.balance_quote.key()), writable(a.balance_base.key()), writable(a.pool.key())];
        let callback = SwapV5Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "swap_v5")]
    pub fn swap_v5_callback(ctx: Context<SwapV5Callback>, output: SignedComputationOutputs<SwapV5Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        let a = ctx.accounts;
        hub::land_hub_order(&mut a.pool, &mut a.hub, &mut a.holder, &mut a.balance_quote, &mut a.balance_base, None, a.computation_account.key(), raw.as_deref())
    }

    /// `swap_amm` on hub balances: an encrypted (buy_base, amount, min_out) against a curve pool.
    pub fn hub_swap_amm(ctx: Context<HubSwapAmm>, computation_offset: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 3]) -> Result<()> {
        let args = hub::start_swap_amm(ctx.accounts, order_pubkey, order_nonce, &order_cts)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [writable(a.hub.key()), writable(a.holder.key()), writable(a.balance_quote.key()), writable(a.balance_base.key()), writable(a.pool.key())];
        let callback = SwapAmmV5Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "swap_amm_v5")]
    pub fn swap_amm_v5_callback(ctx: Context<SwapAmmV5Callback>, output: SignedComputationOutputs<SwapAmmV5Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        let a = ctx.accounts;
        hub::land_hub_order(&mut a.pool, &mut a.hub, &mut a.holder, &mut a.balance_quote, &mut a.balance_base, None, a.computation_account.key(), raw.as_deref())
    }

    /// `provide` on hub balances: an encrypted (add, is_base, amount) on an oracle pool.
    pub fn hub_provide(ctx: Context<HubProvide>, computation_offset: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 3]) -> Result<()> {
        let args = hub::start_provide(ctx.accounts, order_pubkey, order_nonce, &order_cts)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [writable(a.hub.key()), writable(a.holder.key()), writable(a.balance_quote.key()), writable(a.balance_base.key()), writable(a.pool.key()), writable(a.lp_position.key())];
        let callback = ProvideV5Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "provide_v5")]
    pub fn provide_v5_callback(ctx: Context<ProvideV5Callback>, output: SignedComputationOutputs<ProvideV5Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        let a = ctx.accounts;
        hub::land_hub_order(&mut a.pool, &mut a.hub, &mut a.holder, &mut a.balance_quote, &mut a.balance_base, Some(&mut a.lp_position), a.computation_account.key(), raw.as_deref())
    }

    /// `provide_amm` on hub balances: an encrypted (add, quote, base, shares) on a curve pool.
    pub fn hub_provide_amm(ctx: Context<HubProvideAmm>, computation_offset: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 4]) -> Result<()> {
        let args = hub::start_provide_amm(ctx.accounts, order_pubkey, order_nonce, &order_cts)?;
        let a = ctx.accounts;
        a.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let written = [writable(a.hub.key()), writable(a.holder.key()), writable(a.balance_quote.key()), writable(a.balance_base.key()), writable(a.pool.key()), writable(a.lp_position.key())];
        let callback = ProvideAmmV5Callback::callback_ix(computation_offset, &a.mxe_account, &written)?;
        queue_computation(a, computation_offset, args, vec![callback], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "provide_amm_v5")]
    pub fn provide_amm_v5_callback(ctx: Context<ProvideAmmV5Callback>, output: SignedComputationOutputs<ProvideAmmV5Output>) -> Result<()> {
        let raw = hub::answer(output, &ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        let a = ctx.accounts;
        hub::land_hub_order(&mut a.pool, &mut a.hub, &mut a.holder, &mut a.balance_quote, &mut a.balance_base, Some(&mut a.lp_position), a.computation_account.key(), raw.as_deref())
    }

    /// Move a pool onto the hub, one way, by its `lp_authority`. It must be idle, with no user holding
    /// shares. Its old custody accounts keep what legacy ledgers hold, for `withdraw` and `exit_withdraw`.
    /// Raises the pool's exit periods to at least a day (`MIN_STALL_SLOTS`).
    pub fn migrate_pool_to_hub(ctx: Context<MigratePool>) -> Result<()> {
        let a = ctx.accounts;
        hub::check_migration(&a.pool, perps::read_book(&a.perp_book)?.is_some())?;
        a.pool.custody_base = a.hub_custody_base.key();
        a.pool.custody_quote = a.hub_custody_quote.key();
        a.pool.price_source |= HUB_FLAG;
        perps::raise_exit_periods(&mut a.pool);
        emit!(PoolMigrated { pool: a.pool.key() });
        Ok(())
    }

    /// Localnet only: a new pool as they were before the hub, to test the wind-down and the migration.
    /// `exit_periods` replaces both, since pools then could have shorter ones than `init_pool` now takes.
    #[cfg(feature = "localnet")]
    pub fn make_pool_legacy(ctx: Context<MakePoolLegacy>, exit_periods: Option<u64>) -> Result<()> {
        let a = ctx.accounts;
        require!(!a.pool.flow_seeded, PoolError::EpochOpen);
        a.pool.custody_base = a.custody_base.key();
        a.pool.custody_quote = a.custody_quote.key();
        a.pool.price_source &= !HUB_FLAG;
        if let Some(slots) = exit_periods {
            a.pool.stall_slots = slots;
            a.pool.lp_exit_delay_slots = slots;
        }
        Ok(())
    }

    /// See `hub::pool_into_exit`.
    pub fn exit_pool(ctx: Context<ExitPool>) -> Result<()> {
        hub::pool_into_exit(ctx.accounts)
    }

    /// See `hub::hub_into_exit`.
    pub fn exit_hub(ctx: Context<ExitHub>) -> Result<()> {
        hub::hub_into_exit(ctx.accounts)
    }

    /// See `hub::clear_request`.
    pub fn clear_exited_request(ctx: Context<ClearExitedRequest>) -> Result<()> {
        hub::clear_request(ctx.accounts)
    }

    /// See `hub::settle_exited`.
    pub fn exit_settle_balance(ctx: Context<ExitSettleBalance>, opening: BalanceOpening) -> Result<()> {
        hub::settle_exited(ctx.accounts, opening)
    }

    /// See `hub::withdraw_exited`.
    pub fn exit_withdraw_balance(ctx: Context<ExitWithdrawBalance>, opening: BalanceOpening, accept_shortfall: bool) -> Result<()> {
        hub::withdraw_exited(ctx.accounts, opening, accept_shortfall)
    }

    /// See `hub::redeem_exited`.
    pub fn exit_redeem_position(ctx: Context<ExitRedeemPosition>, shares: u64, salt: u128, prefer_base: bool) -> Result<()> {
        hub::redeem_exited(ctx.accounts, shares, salt, prefer_base)
    }
}

/// SHA3-256(quote_le8 ‖ base_le8 ‖ shares_le8 ‖ salt_le16): the same 40 bytes the circuits hash.
pub fn commitment(quote: u64, base: u64, shares: u64, salt: u128) -> [u8; 32] {
    let mut msg = [0u8; 40];
    msg[..8].copy_from_slice(&quote.to_le_bytes());
    msg[8..16].copy_from_slice(&base.to_le_bytes());
    msg[16..24].copy_from_slice(&shares.to_le_bytes());
    msg[24..].copy_from_slice(&salt.to_le_bytes());
    Sha3_256::digest(msg).into()
}

/// Land a swap's or a liquidity order's result: both circuits return the same five outputs. Does
/// nothing in exit mode (a stalled cluster that comes back must not change an exited ledger).
fn land_order(
    pool: &mut Account<Pool>,
    l: &mut Account<Ledger>,
    bal: (u128, [[u8; 32]; 3]),
    owner: (u128, [[u8; 32]; 5]),
    agent: (u128, [[u8; 32]; 5]),
    flow: (u128, [[u8; 32]; 6]),
    c: [u8; 32],
) -> Result<()> {
    require_keys_eq!(l.pool, pool.key(), PoolError::WrongAccount);
    if pool.exit_mode {
        return Ok(());
    }
    pool.last_callback_slot = Clock::get()?.slot;
    pool.swaps_pending = pool.swaps_pending.saturating_sub(1);
    pool.flow_nonce = flow.0;
    pool.flow = flow.1;
    l.store(bal.0, bal.1, owner, agent, c);
    l.clear_pending();
    emit!(Updated { ledger: l.key(), commitment: l.commitment });
    Ok(())
}

/// One epoch's revealed net: what moves between users' custody and the reserve, swaps, liquidity moves and
/// perps together, and the change in users' shares.
pub struct SettledNet {
    pub quote_net_in: bool,
    pub quote_amount: u64,
    pub base_net_in: bool,
    pub base_amount: u64,
    pub shares_net_minted: bool,
    pub shares_amount: u64,
}

/// Both settle instructions' gate. `Some(first)` means queue the settle now, `first` when it only seeds
/// the encrypted zero; `None` means the epoch just closed to new orders.
fn start_settle(pool: &mut Pool) -> Result<Option<bool>> {
    settle_gate(pool, Clock::get()?.slot)
}

fn settle_gate(pool: &mut Pool, now: u64) -> Result<Option<bool>> {
    require!(!pool.exit_mode, PoolError::ExitMode);
    if pool.settle_failing() {
        pool.settle_since = now;
        pool.closing = false;
        return Ok(Some(!pool.flow_seeded));
    }
    require!(pool.settle_since == 0, PoolError::Settling);
    if pool.flow_seeded {
        match pool.settle_readiness(now) {
            SettleReadiness::NotReady => return err!(PoolError::EpochNotReady),
            // Close the epoch to new orders and return without queuing: a steady stream of swaps
            // (honest or a griefer's zero-amount orders) would otherwise keep `swaps_pending`
            // above zero forever. The next call, once the in-flight swaps land, queues the settle.
            SettleReadiness::Close => {
                if !pool.closing {
                    pool.closing = true;
                    emit!(EpochClosing { epoch: pool.epoch + 1 });
                }
                return Ok(None);
            }
            SettleReadiness::Queue => {}
        }
    }
    pool.settle_since = now;
    pool.closing = false;
    Ok(Some(!pool.flow_seeded))
}

/// A settle's callback landed. Records it on a hub pool's hub, and says whether to go on: not once the hub
/// is in exit mode, when owners are paid from their openings instead.
fn hub_answered(pool: &Pool, hub: &mut Option<Box<Account<Hub>>>) -> Result<bool> {
    require!(hub.is_some() == pool.on_hub(), PoolError::WrongAccount);
    let Some(hub) = hub else { return Ok(true) };
    if hub.exit_mode {
        return Ok(false);
    }
    hub.succeeded(Clock::get()?.slot);
    Ok(true)
}

/// A settle's computation failed: nothing moved and the flow is untouched, so anyone may try again.
fn land_failed_settle(pool: &mut Pool, hub: &mut Option<Box<Account<Hub>>>) -> Result<()> {
    require!(hub.is_some() == pool.on_hub(), PoolError::WrongAccount);
    let now = Clock::get()?.slot;
    if let Some(hub) = hub {
        hub.settle_failed(now);
    }
    pool.settle_failed(now);
    emit!(SettleFailed { epoch: pool.epoch + 1 });
    Ok(())
}

/// Move the revealed net: users paid in on net means custody → reserve; users took out on net means
/// reserve → custody. The circuits' solvency check guarantees the reserve covers it. Returns the reserve
/// after it, as (base, quote).
#[inline(never)]
fn move_settled_net<'info>(
    pool: &Account<'info, Pool>,
    hub: &Option<Box<Account<'info, Hub>>>,
    token_program: &Program<'info, Token>,
    custody_base: &Account<'info, TokenAccount>,
    custody_quote: &Account<'info, TokenAccount>,
    reserve_base: &mut Account<'info, TokenAccount>,
    reserve_quote: &mut Account<'info, TokenAccount>,
    net: &SettledNet,
) -> Result<(u64, u64)> {
    require_keys_eq!(custody_base.key(), pool.custody(true), PoolError::WrongAccount);
    require_keys_eq!(custody_quote.key(), pool.custody(false), PoolError::WrongAccount);
    require_keys_eq!(reserve_base.key(), pool.reserve(true), PoolError::WrongAccount);
    require_keys_eq!(reserve_quote.key(), pool.reserve(false), PoolError::WrongAccount);
    let signer = pool.signer();
    let seeds = signer.seeds();
    for (custody, reserve, paid_in, amount) in [
        (custody_quote, &*reserve_quote, net.quote_net_in, net.quote_amount),
        (custody_base, &*reserve_base, net.base_net_in, net.base_amount),
    ] {
        if amount == 0 {
            continue;
        }
        // A hub pool's custody is the hub's to move.
        if let (true, Some(hub)) = (paid_in, hub) {
            hub::pay_into_reserve(token_program, hub, custody, reserve, amount)?;
            continue;
        }
        let (from, to) = if paid_in { (custody, reserve) } else { (reserve, custody) };
        let accounts = Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: pool.to_account_info() };
        token::transfer(CpiContext::new_with_signer(token_program.key(), accounts, &[&seeds]), amount)?;
    }
    reserve_base.reload()?;
    reserve_quote.reload()?;
    Ok((reserve_base.amount, reserve_quote.amount))
}

/// Start the next epoch from the reserve as the net left it. `owed` is what perp traders are owed out of
/// that reserve; the rest is the LPs'.
#[inline(never)]
fn finish_settle(pool: &mut Pool, net: &SettledNet, flow: (u128, [[u8; 32]; 6]), rb: u64, rq: u64, owed: u64) -> Result<()> {
    let clock = Clock::get()?;
    // Users' shares changed by the revealed net. Burns are bounded by shares users hold, so the
    // total can't go below the protocol's.
    pool.total_shares = if net.shares_net_minted {
        pool.total_shares.checked_add(net.shares_amount).ok_or(PoolError::Overflow)?
    } else {
        pool.total_shares.checked_sub(net.shares_amount).ok_or(PoolError::Overflow)?
    };
    if pool.is_curve() {
        // The curve moved by the epoch's net: its new spot prices shares and, if it ever comes
        // to that, exit mode. A pool the range math can't price (absurd sizes) keeps its last
        // price rather than block the settle; its swaps are refused by the same check.
        let (lo, hi) = pool.amm_range();
        match amm_spot(rb, rq, lo, hi, pool.base_scale) {
            Ok(p) => pool.price = p,
            Err(_) => msg!("curve price unchanged: reserves out of the range math's bounds"),
        }
    }
    pool.refresh_share_value_less(rb, rq, owed)?;
    pool.record_nav(clock.unix_timestamp);
    pool.last_callback_slot = clock.slot;
    pool.flow_nonce = flow.0;
    pool.flow = flow.1;
    if pool.flow_seeded {
        pool.epoch += 1;
    }
    pool.flow_seeded = true;
    pool.settle_since = 0;
    pool.closing = false;
    if !pool.exit_mode {
        pool.exit_mode_slot = 0; // No longer failing (`settle_failed`).
    }
    pool.orders_in_epoch = 0;
    pool.epoch_start_slot = clock.slot;
    emit!(EpochSettled {
        epoch: pool.epoch,
        quote_net_in: net.quote_net_in,
        quote_amount: net.quote_amount,
        base_net_in: net.base_net_in,
        base_amount: net.base_amount,
        shares_net_minted: net.shares_net_minted,
        shares_amount: net.shares_amount,
        share_value_e9: pool.share_value_e9,
    });
    Ok(())
}

// ---- reserve shares (pure, unit-tested) -----------------------------------------------------------

/// Shares minted for `value` (quote base units) paid into a reserve worth `reserve_value` with
/// `total_shares` outstanding. Rounded down. The first deposit, or one into a reserve with no shares
/// or no value left, mints one share per unit of value.
pub fn shares_for_value(value: u64, total_shares: u64, reserve_value: u64) -> Result<u64> {
    if total_shares == 0 || reserve_value == 0 {
        return Ok(value);
    }
    let s = (value as u128) * (total_shares as u128) / (reserve_value as u128);
    u64::try_from(s).map_err(|_| PoolError::Overflow.into())
}

/// Shares to burn to take `value` out. Rounded up, so a withdrawal never takes more than its shares
/// are worth.
pub fn shares_to_burn(value: u64, total_shares: u64, reserve_value: u64) -> Result<u64> {
    require!(total_shares > 0 && reserve_value > 0, PoolError::NotEnoughShares);
    let s = ((value as u128) * (total_shares as u128)).div_ceil(reserve_value as u128);
    u64::try_from(s).map_err(|_| PoolError::Overflow.into())
}

/// What `shares` are worth, rounded down.
pub fn value_of_shares(shares: u64, total_shares: u64, reserve_value: u64) -> Result<u64> {
    if total_shares == 0 {
        return Ok(0);
    }
    let v = (shares as u128) * (reserve_value as u128) / (total_shares as u128);
    u64::try_from(v).map_err(|_| PoolError::Overflow.into())
}

fn writable(pubkey: Pubkey) -> CallbackAccount {
    CallbackAccount { pubkey, is_writable: true }
}
fn readonly(pubkey: Pubkey) -> CallbackAccount {
    CallbackAccount { pubkey, is_writable: false }
}

// ---- oracle --------------------------------------------------------------------------------------

/// Pyth's Solana receiver program: the same id on devnet and mainnet. A `PriceUpdateV2` account it
/// owns has already had its Wormhole signatures verified by that program, which is what makes it
/// safe to read an update somebody else posted and paid for. We therefore pin the **feed id**, not
/// an account address: any fresh, fully verified SOL/USD update is acceptable, so `refresh_price`
/// stays permissionless and no keeper sits in the trust path.
pub const PYTH_RECEIVER_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

/// Price sources, stored on `Pool` as a `u8` so the account layout never depends on enum encoding.
pub const PRICE_SOURCE_STUB: u8 = 0;
pub const PRICE_SOURCE_PYTH_PULL: u8 = 1;
/// A constant-product curve pool (`init_amm_pool` only): priced by its own reserves, never an oracle.
/// `Pool::price` then holds the spot price at the last settle, for share values and exit mode.
pub const PRICE_SOURCE_CURVE: u8 = 2;

/// A Pyth `PriceUpdateV2`, hand-decoded.
///
/// The official `pyth-solana-receiver-sdk` is not usable here: it declares `anchor-lang` with
/// default features, which re-enables the `solana-v3` cohort and collides with this workspace's
/// `solana-v4`, and that cannot be overridden from a transitive dependency. The layout below is
/// fixed, and `tests/` golden-tests it against bytes captured from a live devnet account, the same
/// way `packages/shared/src/vault.ts` golden-tests its hand-written `Vault` decoder against the IDL.
///
/// ```text
///   0    discriminator       8
///   8    write_authority     32
///   40   verification_level  1   (0 = Partial, then 1 byte num_signatures; 1 = Full)
///   41   feed_id             32
///   73   price               i64
///   81   conf                u64
///   89   exponent            i32
///   93   publish_time        i64
///   101  prev_publish_time   i64
///   109  ema_price           i64
///   117  ema_conf            u64
///   125  posted_slot         u64
///   133  (1 padding byte: the account is allocated at the Partial size, 134)
/// ```
mod price_update_v2 {
    /// Anchor's account discriminator for `PriceUpdateV2`. The receiver owns other account types
    /// too (its config, TWAP updates), so the owner check alone doesn't say which one this is.
    pub const DISCRIMINATOR: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];
    pub const MIN_LEN: usize = 133;
    pub const VERIFICATION_LEVEL: usize = 40;
    pub const FULL: u8 = 1;
    pub const FEED_ID: usize = 41;
    pub const PRICE: usize = 73;
    pub const CONF: usize = 81;
    pub const EXPONENT: usize = 89;
    pub const PUBLISH_TIME: usize = 93;
    pub const POSTED_SLOT: usize = 125;
}

/// One oracle read, normalised so nothing downstream knows which oracle it came from.
pub struct OraclePrice {
    /// Quote base units per whole base token, the unit `Pool::price` is in.
    pub price: u64,
    /// The oracle's confidence interval, as a fraction of the price in bps.
    pub conf_bps: u16,
    /// The slot the update was posted to Solana in. Informational only: anyone can post an old
    /// signed update into a fresh account, so this says nothing about how old the *price* is.
    pub posted_slot: u64,
    /// When Pyth's publishers produced the price (unix seconds). The only honest staleness clock.
    pub publish_time: i64,
}

fn le_i64(d: &[u8], at: usize) -> i64 {
    i64::from_le_bytes(d[at..at + 8].try_into().unwrap())
}
fn le_u64(d: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(d[at..at + 8].try_into().unwrap())
}

/// Is a price published at `publish_time` still usable at cluster time `now_ts`?
///
/// Measured on Pyth's `publish_time`, as Pyth's own `get_price_no_older_than` does, and never on
/// `posted_slot`: the receiver accepts any validly signed update, however old, so an update posted
/// a moment ago can carry an hour-old price. A `publish_time` slightly ahead of the cluster clock
/// (validator clock drift) counts as age zero.
pub fn price_is_fresh(now_ts: i64, publish_time: i64, max_age_secs: u64) -> bool {
    let age = now_ts.saturating_sub(publish_time);
    age <= 0 || (age as u64) <= max_age_secs
}

/// Read a Pyth pull update, checking everything that stands between us and a forged or dead price:
/// the owning program, the feed id, full signature verification, and a positive price. Staleness
/// and the ceilings are `Pool::accept_oracle`'s, which has the pool's parameters.
fn read_pyth_pull(ai: &UncheckedAccount, expected_feed_id: &[u8; 32], quote_decimals: u8) -> Result<OraclePrice> {
    require_keys_eq!(*ai.owner, PYTH_RECEIVER_ID, PoolError::BadFeed);
    let d = ai.try_borrow_data()?;
    decode_price_update(&d, expected_feed_id, quote_decimals)
}

/// The pure half of the read: everything that depends only on the account's bytes. Split out so the
/// layout can be golden-tested against bytes captured from a live devnet account without a validator.
fn decode_price_update(d: &[u8], expected_feed_id: &[u8; 32], quote_decimals: u8) -> Result<OraclePrice> {
    require!(d.len() >= price_update_v2::MIN_LEN, PoolError::BadFeed);
    require!(d[..8] == price_update_v2::DISCRIMINATOR, PoolError::BadFeed);
    require!(d[price_update_v2::VERIFICATION_LEVEL] == price_update_v2::FULL, PoolError::PartialVerification);
    require!(&d[price_update_v2::FEED_ID..price_update_v2::FEED_ID + 32] == expected_feed_id, PoolError::FeedMismatch);

    let raw = le_i64(d, price_update_v2::PRICE);
    require!(raw > 0, PoolError::BadPrice);
    let raw = raw as u128;
    let conf = le_u64(d, price_update_v2::CONF) as u128;
    let expo = i32::from_le_bytes(d[price_update_v2::EXPONENT..price_update_v2::EXPONENT + 4].try_into().unwrap());

    // conf_bps is a ratio, so it is computed before any unit conversion. Rounded up: a wider stated
    // uncertainty is the conservative reading.
    let conf_bps = conf
        .saturating_mul(BPS as u128)
        .div_ceil(raw)
        .min(u16::MAX as u128) as u16;

    // Pyth reports price × 10^expo in USD. We want quote base units per whole base token, so the
    // net power of ten is `expo + quote_decimals`, i.e. a multiply or divide by `quote_scale`.
    // Rounded down; `ask_bid` applies the pool-favouring rounding on top.
    let shift = expo
        .checked_add(quote_decimals as i32)
        .ok_or(PoolError::BadPrice)?;
    let price = if shift >= 0 {
        let m = 10u128.checked_pow(u32::try_from(shift).map_err(|_| PoolError::BadPrice)?).ok_or(PoolError::BadPrice)?;
        raw.checked_mul(m).ok_or(PoolError::Overflow)?
    } else {
        let dvs = 10u128
            .checked_pow(u32::try_from(-shift).map_err(|_| PoolError::BadPrice)?)
            .ok_or(PoolError::BadPrice)?;
        raw / dvs
    };
    let price = u64::try_from(price).map_err(|_| PoolError::Overflow)?;
    require!(price > 0, PoolError::BadPrice);

    Ok(OraclePrice {
        price,
        conf_bps,
        posted_slot: le_u64(d, price_update_v2::POSTED_SLOT),
        publish_time: le_i64(d, price_update_v2::PUBLISH_TIME),
    })
}

// ---- state ---------------------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct PoolParams {
    /// Charged on both sides: a buy pays price × (1 + fee), a sell receives price × (1 − fee).
    pub fee_bps: u16,
    /// Settle is allowed once an epoch is this old (about 150 slots = 1 minute).
    pub epoch_slots: u64,
    /// Settle also needs this many orders (0 means one is enough). Raise it for a bigger anonymity set.
    pub min_orders: u32,
    /// How long a request may go unserved before anyone can enter exit mode (7 days on mainnet). At least
    /// `MIN_STALL_SLOTS`, about a day.
    pub stall_slots: u64,
    /// In exit mode, how long owners have before `lp_authority` may take the reserve back.
    pub lp_exit_delay_slots: u64,
    /// A price older than this many seconds, by Pyth's `publish_time` against the cluster clock, is
    /// refused by `refresh_price` and by `swap`.
    pub max_price_age_secs: u64,
    /// Which oracle `refresh_price` decodes: `PRICE_SOURCE_*`. `Stub` is localnet-only.
    pub price_source: u8,
    /// The Pyth feed id this pool prices from. Pinned instead of a feed *account*, because Pyth's
    /// pull updates live at addresses third-party keepers own and recycle.
    pub expected_feed_id: [u8; 32],
    /// Refuse a price whose confidence interval is wider than this, in bps of the price.
    pub max_conf_bps: u16,
    /// How much of the oracle's confidence to charge as spread: `k_conf_bps · conf_bps / BPS`.
    pub k_conf_bps: u16,
    /// Inventory skew strength. 0 disables skew and reproduces M1's flat-fee behaviour.
    pub k_skew_bps: u16,
    /// The base-asset share of the reserve the pool aims to hold, in bps (5_000 = 50/50 by value).
    pub target_base_bps: u16,
    /// Ceiling on the total one-sided spread. Over it, `refresh_price` refuses rather than quoting
    /// an absurd price: reject, never clamp (CLAUDE.md rule 2).
    pub max_spread_bps: u16,
}

impl PoolParams {
    fn check(&self) -> Result<()> {
        require!((self.fee_bps as u64) < BPS, PoolError::BadParams);
        require!(self.epoch_slots > 0 && self.max_price_age_secs > 0, PoolError::BadParams);
        // Exit mode is one-way: a short outage must not be enough for it.
        require!(self.stall_slots >= perps::MIN_STALL_SLOTS, PoolError::BadParams);
        require!(
            matches!(self.price_source, PRICE_SOURCE_STUB | PRICE_SOURCE_PYTH_PULL),
            PoolError::BadParams
        );
        // A stub price is a trusted human posting a number: never outside localnet tests.
        #[cfg(not(feature = "localnet"))]
        require!(self.price_source != PRICE_SOURCE_STUB, PoolError::StubPriceNotAllowed);
        require!(self.price_source == PRICE_SOURCE_STUB || self.expected_feed_id != [0u8; 32], PoolError::BadParams);
        require!((self.max_conf_bps as u64) < BPS && (self.max_spread_bps as u64) < BPS, PoolError::BadParams);
        require!(self.target_base_bps as u64 <= BPS, PoolError::BadParams);
        // The widest spread these parameters can ever produce must fit under the ceiling. Otherwise
        // one-sided flow can push the skew past it, and then every swap is refused, including the
        // ones that would rebalance the reserve, and `refresh_price` stops too. Reject such a pool
        // at creation rather than clamp trades later (CLAUDE.md rule 2).
        require!(self.worst_spread_bps() <= self.max_spread_bps as u64, PoolError::BadParams);
        // In exit mode, owners get at least a full stall period before the LP can take the reserve
        // back. A zero delay would let the LP drain it before anyone credited in an unsettled epoch
        // could exit.
        require!(self.lp_exit_delay_slots >= self.stall_slots, PoolError::BadParams);
        Ok(())
    }

    /// fee + the conf term at the confidence ceiling + the largest possible |skew|.
    fn worst_spread_bps(&self) -> u64 {
        let target = self.target_base_bps as u64;
        let max_gap = target.max(BPS - target);
        self.fee_bps as u64 + (self.k_conf_bps as u64) * (self.max_conf_bps as u64) / BPS + (self.k_skew_bps as u64) * max_gap / BPS
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SettleReadiness {
    NotReady,
    /// Due, but swaps are in flight: close the epoch to new orders and wait for them.
    Close,
    Queue,
}

#[account]
#[derive(InitSpace)]
#[cfg_attr(test, derive(Default))]
pub struct Pool {
    // Must stay first: ENC_OFFSET points at these two fields.
    pub flow_nonce: u128,
    pub flow: [[u8; 32]; 6],
    pub flow_seeded: bool,
    pub base_mint: Pubkey,
    pub quote_mint: Pubkey,
    /// 10^base_decimals: prices are quote base units per whole base token.
    pub base_scale: u64,
    /// The pool's four token accounts (PDAs, authority = the pool), kept here so handlers don't
    /// re-derive them.
    pub custody_base: Pubkey,
    pub custody_quote: Pubkey,
    pub reserve_base: Pubkey,
    pub reserve_quote: Pubkey,
    pub lp_authority: Pubkey,
    pub price_authority: Pubkey,
    pub fee_bps: u16,
    pub epoch_slots: u64,
    pub min_orders: u32,
    pub stall_slots: u64,
    pub lp_exit_delay_slots: u64,
    pub max_price_age_secs: u64,
    pub price: u64,
    /// Pyth's `publish_time` of the stored price (unix seconds). Freshness and the never-backwards
    /// rule are both measured on it, never on when the price was posted or refreshed.
    pub price_publish_time: i64,
    /// 10^quote_decimals, and the decimals themselves: the oracle conversion needs the exponent.
    pub quote_scale: u64,
    pub quote_decimals: u8,
    /// `PRICE_SOURCE_*`, plus `HUB_FLAG`. Read it with `source()` and `on_hub()`.
    pub price_source: u8,
    pub expected_feed_id: [u8; 32],
    pub max_conf_bps: u16,
    pub k_conf_bps: u16,
    pub k_skew_bps: u16,
    pub target_base_bps: u16,
    pub max_spread_bps: u16,
    /// The confidence of the price currently stored, in bps: `ask_bid` widens the spread by it.
    pub conf_bps: u16,
    /// Settles done so far. A swap belongs to epoch `epoch + 1` until the next settle lands.
    pub epoch: u64,
    pub epoch_start_slot: u64,
    pub orders_in_epoch: u32,
    /// Swaps queued whose callback hasn't landed. Settle waits for zero.
    pub swaps_pending: u32,
    /// Slot the in-flight settle was queued at, or the last one failed at (`settle_failing`); 0 when
    /// there is neither.
    pub settle_since: u64,
    /// The epoch is due and a settle was asked for while swaps were still in flight: new swaps are
    /// refused until the settle lands, so the in-flight ones can drain. With `settle_since` set, it
    /// means the last settle failed and may be retried.
    pub closing: bool,
    pub last_callback_slot: u64,
    pub exit_mode: bool,
    /// Before exit mode: when the settle first failed, 0 if it hasn't since one last landed.
    pub exit_mode_slot: u64,
    /// Every share of the reserve outstanding at the last settle: the protocol's plus users'.
    pub total_shares: u64,
    /// `lp_authority`'s shares (public). Users' shares are encrypted in their ledgers; only their
    /// total, `total_shares - protocol_shares`, is known, and only as of the last settle.
    pub protocol_shares: u64,
    /// The reserve's value per share at the oracle mid, in quote base units × SHARE_SCALE, as of the
    /// last settle or protocol liquidity change. 0 until there are shares and a price.
    pub share_value_e9: u64,
    /// Hourly `share_value_e9` history, a ring of NAV_POINTS: APR without an indexer.
    pub nav: [NavPoint; NAV_POINTS],
    /// Where the next NAV point is written.
    pub nav_next: u8,
    /// The price stored when exit mode began: shares are redeemed at it.
    pub exit_price: u64,
    /// The reserve's value and share count, frozen at the first redemption after the exit window
    /// (custody claims, paid first, may have drawn on the reserve until then), then reduced by each
    /// redemption so every share is paid the same.
    pub exit_nav_set: bool,
    pub exit_reserve_value: u64,
    pub exit_total_shares: u64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct NavPoint {
    pub ts: i64,
    pub share_value_e9: u64,
}

/// A curve pool's parameters, chosen by its creator. Mirrors amm.ts `AmmParams`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct AmmParams {
    /// One of AMM_FEE_TIERS_BPS, taken from what each order pays in. It stays in the reserve.
    pub fee_bps: u16,
    pub epoch_slots: u64,
    pub stall_slots: u64,
    pub lp_exit_delay_slots: u64,
    /// Per epoch and per direction, the most that may be paid in, in bps of the reserve paid into.
    pub max_flow_bps: u16,
    /// The creator's liquidity can't be removed for this long, in exit mode as well.
    pub creator_lock_secs: i64,
    /// The pool-wide price range, in the pool's price units (quote base units per whole base
    /// token). Both 0: full range. Otherwise see `check_range` and `amm_offsets`.
    pub price_min: u64,
    pub price_max: u64,
}

impl AmmParams {
    fn check(&self) -> Result<()> {
        require!(AMM_FEE_TIERS_BPS.contains(&self.fee_bps), PoolError::BadParams);
        require!(self.epoch_slots > 0 && self.stall_slots >= perps::MIN_STALL_SLOTS, PoolError::BadParams);
        // As for oracle pools: owners get at least a full stall period before the creator can leave.
        require!(self.lp_exit_delay_slots >= self.stall_slots, PoolError::BadParams);
        require!(self.max_flow_bps > 0 && self.max_flow_bps <= MAX_FLOW_BPS_LIMIT, PoolError::BadParams);
        require!(self.creator_lock_secs >= 0, PoolError::BadParams);
        check_range(self.price_min, self.price_max)
    }
}

/// Both zero (full range), or 0 < min < max, at least RANGE_MIN_WIDTH_BPS wide and less than
/// 2^RANGE_MAX_RATIO_LOG2 apart. Mirrors amm.ts `checkRange`.
pub fn check_range(price_min: u64, price_max: u64) -> Result<()> {
    if price_min == 0 && price_max == 0 {
        return Ok(());
    }
    let (lo, hi) = (price_min as u128, price_max as u128);
    require!(lo > 0 && hi > lo, PoolError::BadParams);
    require!(hi * 10_000 >= lo * (10_000 + RANGE_MIN_WIDTH_BPS), PoolError::BadParams);
    require!(hi < lo << RANGE_MAX_RATIO_LOG2, PoolError::BadParams);
    Ok(())
}

// ---- price range (Phase B) ---------------------------------------------------------------------
//
// A ranged curve pool is x·y=k on virtual reserves (x + vx, y + vy); its price stays inside
// [price_min, price_max], reaching a bound exactly when one real side runs out, which the circuit's
// solvency check (against the real reserves) refuses to pass. Only the two bounds are stored: the
// offsets follow from the real reserves every time. Derivation and rounding: amm.ts, which these
// functions mirror step for step (golden tests on both sides). Every step stays inside u128.

const Q48: u128 = 1 << 48;
const Q64: u128 = 1 << 64;

/// floor(√n). Newton from above. Mirrors amm.ts `isqrt`.
pub fn isqrt_u128(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let bits = 128 - n.leading_zeros();
    let mut x: u128 = 1 << bits.div_ceil(2);
    loop {
        let y = (x + n / x) >> 1;
        if y >= x {
            return x;
        }
        x = y;
    }
}

/// √(price_max / price_min) in Q48, rounded down; the range must have passed `check_range`.
/// Mirrors amm.ts `rangeRoot`.
pub fn range_root(price_min: u64, price_max: u64) -> u128 {
    let (lo, hi) = (price_min as u128, price_max as u128);
    // floor(hi · 2^96 / lo) by long division, so no step passes 2^128.
    let q = hi / lo;
    let r = hi % lo;
    let d1 = (r << 64) / lo;
    let r1 = (r << 64) % lo;
    let d2 = (r1 << 32) / lo;
    isqrt_u128((q << 96) + (d1 << 32) + d2)
}

/// The offsets (vx added to the real base, vy to the real quote) of a ranged pool; (0, 0) at full
/// range. Refused when the reserve is empty or a step would pass u128. Mirrors amm.ts `rangeOffsets`.
pub fn amm_offsets(reserve_base: u64, reserve_quote: u64, price_min: u64, price_max: u64, base_scale: u64) -> Result<(u128, u128)> {
    if price_min == 0 {
        return Ok((0, 0));
    }
    let r = range_root(price_min, price_max);
    let m = r - Q48;
    let s = base_scale as u128;
    // X′: the base valued at √(min·max), in quote units; the first division's remainder is kept.
    let n = (reserve_base as u128) * (price_min as u128);
    let wr = (n / s).checked_mul(r).ok_or(PoolError::Overflow)?;
    let xv = wr.checked_add((n % s) * r / s).ok_or(PoolError::Overflow)? >> 48;
    let b = xv.checked_add(reserve_quote as u128).ok_or(PoolError::Overflow)?;
    require!(b > 0, PoolError::NoReserve);
    // Scale both down to 62 bits (vy is linear in them), solve, scale back.
    let shift = (128 - b.leading_zeros()).saturating_sub(62);
    let (xn, yn) = (xv >> shift, (reserve_quote as u128) >> shift);
    let bn = xn + yn;
    let fx = (xn << 64) / bn;
    let fy = (yn << 64) / bn;
    let u = (fx * fy) >> 64;
    let t = (((u << 2) >> 16) * m) >> 32;
    let root = isqrt_u128((Q64 + t) << 32);
    let vyn = bn * (Q48 + root) / (2 * m);
    require!(shift == 0 || vyn.leading_zeros() >= shift, PoolError::Overflow);
    let vy = vyn << shift;
    let k = vy.checked_mul(s).ok_or(PoolError::Overflow)?;
    let kk = k / (price_min as u128);
    require!(kk.leading_zeros() >= 48, PoolError::Overflow);
    Ok(((kk << 48) / r, vy))
}

/// The reserves a swap is priced from: the real ones plus the range's offsets, each > 0 and within
/// u64 (the circuit's inputs). Mirrors amm.ts `pricingReserves`. Returns (base, quote).
pub fn amm_pricing(reserve_base: u64, reserve_quote: u64, price_min: u64, price_max: u64, base_scale: u64) -> Result<(u64, u64)> {
    let (vx, vy) = amm_offsets(reserve_base, reserve_quote, price_min, price_max, base_scale)?;
    let pb = u64::try_from(reserve_base as u128 + vx).map_err(|_| PoolError::Overflow)?;
    let pq = u64::try_from(reserve_quote as u128 + vy).map_err(|_| PoolError::Overflow)?;
    require!(pb > 0 && pq > 0, PoolError::NoReserve);
    Ok((pb, pq))
}

/// A curve pool's spot price from its pricing reserves. Rounding can land a unit outside a range
/// (amm.ts tests show it at the lower bound); the true price can't, so it is held inside.
pub fn amm_spot(reserve_base: u64, reserve_quote: u64, price_min: u64, price_max: u64, base_scale: u64) -> Result<u64> {
    let (pb, pq) = amm_pricing(reserve_base, reserve_quote, price_min, price_max, base_scale)?;
    let p = spot_price(pq, pb, base_scale);
    Ok(if price_min == 0 { p } else { p.clamp(price_min, price_max) })
}

/// `init_amm_pool`'s mint: one share per quote base unit of value at the opening price, read from the
/// pricing reserves (`price_base`, `price_quote`): exactly 2 × quote at full range. MIN_LOCKED_SHARES
/// of them are owned by nobody. Returns (total, creator's). Mirrors amm.ts `initShares`.
pub fn amm_init_shares(base_amount: u64, quote_amount: u64, price_base: u64, price_quote: u64) -> Result<(u64, u64)> {
    require!(base_amount > 0 && quote_amount > 0 && price_base > 0, PoolError::ZeroAmount);
    let base_value = (base_amount as u128) * (price_quote as u128) / (price_base as u128);
    let total = u64::try_from(quote_amount as u128 + base_value).map_err(|_| PoolError::Overflow)?;
    require!(total > MIN_LOCKED_SHARES, PoolError::ZeroAmount);
    Ok((total, total - MIN_LOCKED_SHARES))
}

/// Both assets for `shares` of a curve reserve, pro rata, rounded down. Mirrors amm.ts `lpRemove`.
pub fn amm_pro_rata(shares: u64, total_shares: u64, reserve_quote: u64, reserve_base: u64) -> Result<(u64, u64)> {
    require!(total_shares > 0 && shares <= total_shares, PoolError::NotEnoughShares);
    let q = (shares as u128) * (reserve_quote as u128) / (total_shares as u128);
    let b = (shares as u128) * (reserve_base as u128) / (total_shares as u128);
    Ok((q as u64, b as u64))
}

/// A curve pool's side account: what doesn't fit `Pool` without changing its layout.
#[account]
#[derive(InitSpace)]
pub struct AmmConfig {
    pub pool: Pubkey,
    pub creator: Pubkey,
    pub index: u64,
    pub max_flow_bps: u16,
    /// Unix seconds. Before it the creator's shares can't leave, whatever mode the pool is in: a
    /// creator who forces exit mode (a request whose destination they close) only delays itself.
    pub lock_until: i64,
    pub bump: u8,
}

/// One per pair and fee tier: which curve pool is the live one. A new pool at the same fee may
/// replace it only once it is in exit mode or empty, so a dead pool never blocks the tier for good.
#[account]
#[derive(InitSpace)]
pub struct AmmSlot {
    pub base_mint: Pubkey,
    pub quote_mint: Pubkey,
    pub fee_bps: u16,
    /// The live pool's index; meaningless while `current_pool` is default (no pool yet).
    pub current_index: u64,
    pub current_pool: Pubkey,
    pub bump: u8,
}

/// Whether a slot may move to `index`, given its live pool (if any). Pure, so it is unit-tested.
pub fn amm_slot_allows(slot_pool: Pubkey, slot_index: u64, index: u64, prev: Option<(Pubkey, bool, u64)>) -> Result<()> {
    if slot_pool == Pubkey::default() {
        require!(index == 0, PoolError::BadPoolIndex);
        return Ok(());
    }
    require!(index == slot_index.checked_add(1).ok_or(PoolError::Overflow)?, PoolError::BadPoolIndex);
    let (key, exit_mode, total_shares) = prev.ok_or(PoolError::PoolStillLive)?;
    require_keys_eq!(key, slot_pool, PoolError::WrongAccount);
    require!(exit_mode || total_shares <= MIN_LOCKED_SHARES, PoolError::PoolStillLive);
    Ok(())
}

/// The seeds a pool signs with, owned so the slices outlive the call that builds them. An oracle pool
/// is `[POOL_SEED, base, quote]`; a curve pool `[AMM_POOL_SEED, base, quote, fee_bps, index]`.
pub struct PoolSigner {
    curve: bool,
    base: Pubkey,
    quote: Pubkey,
    fee: [u8; 2],
    index: [u8; 8],
    bump: [u8; 1],
}

impl PoolSigner {
    fn seeds(&self) -> Vec<&[u8]> {
        if self.curve {
            vec![AMM_POOL_SEED, self.base.as_ref(), self.quote.as_ref(), &self.fee, &self.index, &self.bump]
        } else {
            vec![POOL_SEED, self.base.as_ref(), self.quote.as_ref(), &self.bump]
        }
    }
}

/// A curve pool's spot price from its reserves: quote base units per whole base token, rounded down.
/// Mirrors amm.ts `spotPrice`.
pub fn spot_price(reserve_quote: u64, reserve_base: u64, base_scale: u64) -> u64 {
    if reserve_base == 0 {
        return 0;
    }
    u64::try_from((reserve_quote as u128) * (base_scale as u128) / (reserve_base as u128)).unwrap_or(u64::MAX)
}

impl Pool {
    fn is_curve(&self) -> bool {
        self.source() == PRICE_SOURCE_CURVE
    }
    /// `price_source` without the hub flag.
    fn source(&self) -> u8 {
        self.price_source & !HUB_FLAG
    }
    /// Custody is the hub's (hub.rs). Otherwise the pool keeps its own, for legacy ledgers.
    fn on_hub(&self) -> bool {
        self.price_source & HUB_FLAG != 0
    }
    /// The legacy paths, on pools that haven't moved to the hub.
    fn require_legacy(&self) -> Result<()> {
        require!(!self.on_hub(), PoolError::MovedToHub);
        Ok(())
    }
    /// A curve pool keeps its index in the first 8 bytes of `expected_feed_id`, which it never uses
    /// for a feed: the account layout must not change (the devnet oracle pool has to keep loading).
    fn amm_index(&self) -> u64 {
        u64::from_le_bytes(self.expected_feed_id[..8].try_into().unwrap())
    }
    /// A curve pool's price range, (price_min, price_max), in the next 16 bytes; (0, 0) is full range,
    /// which is what every pool created before ranges reads.
    fn amm_range(&self) -> (u64, u64) {
        (
            u64::from_le_bytes(self.expected_feed_id[8..16].try_into().unwrap()),
            u64::from_le_bytes(self.expected_feed_id[16..24].try_into().unwrap()),
        )
    }
    fn signer(&self) -> PoolSigner {
        PoolSigner {
            curve: self.is_curve(),
            base: self.base_mint,
            quote: self.quote_mint,
            fee: self.fee_bps.to_le_bytes(),
            index: self.amm_index().to_le_bytes(),
            bump: [self.bump],
        }
    }
    /// The settle callbacks' last account: the hub, or (an absent optional account) this program's id.
    fn hub_callback_account(&self) -> CallbackAccount {
        if self.on_hub() {
            writable(Pubkey::find_program_address(&[HUB_SEED], &crate::ID).0)
        } else {
            readonly(crate::ID)
        }
    }
    fn require_oracle_pool(&self) -> Result<()> {
        require!(!self.is_curve(), PoolError::WrongPriceSource);
        Ok(())
    }
    fn require_curve_pool(&self) -> Result<()> {
        require!(self.is_curve(), PoolError::WrongPriceSource);
        Ok(())
    }
    /// No order is queued, in flight or settling: the reserve is exactly what the last settle left.
    pub fn settle_failing(&self) -> bool {
        self.settle_since != 0 && self.closing
    }

    fn settle_failed(&mut self, now: u64) {
        if self.exit_mode || self.settle_since == 0 {
            return;
        }
        if self.exit_mode_slot == 0 {
            self.exit_mode_slot = now;
        }
        self.settle_since = now;
        self.closing = true;
    }

    /// Since when the settle has been stuck, for exit mode: queued and unanswered since then, or failing
    /// since then. Failures count only if they span `stall_slots`: one, followed by a quiet day, shows
    /// nothing.
    pub fn settle_stalled(&self, now: u64) -> Result<u64> {
        if self.settle_failing() {
            stalled(self.exit_mode_slot, self.settle_since, self.stall_slots, self.last_callback_slot)?;
            return Ok(self.exit_mode_slot);
        }
        stalled(self.settle_since, now, self.stall_slots, self.last_callback_slot)?;
        Ok(self.settle_since)
    }

    fn between_epochs(&self) -> bool {
        self.orders_in_epoch == 0 && self.swaps_pending == 0 && self.settle_since == 0
    }

    /// The reserve's value at `price`, in quote base units: quote plus base at the mid. Rounded down.
    fn reserve_value(&self, reserve_base: u64, reserve_quote: u64, price: u64) -> Result<u64> {
        let base_value = (reserve_base as u128) * (price as u128) / (self.base_scale as u128);
        u64::try_from(base_value + reserve_quote as u128).map_err(|_| PoolError::Overflow.into())
    }

    /// `amount` of one asset in quote base units at `price`: exact for quote; base rounded down, or
    /// up with `round_up` (used when burning shares, so the pool never pays out more than it takes).
    fn value_of(&self, is_base: bool, amount: u64, price: u64, round_up: bool) -> Result<u64> {
        if !is_base {
            return Ok(amount);
        }
        require!(price > 0, PoolError::StalePrice);
        let n = (amount as u128) * (price as u128);
        let d = self.base_scale as u128;
        let v = if round_up { n.div_ceil(d) } else { n / d };
        u64::try_from(v).map_err(|_| PoolError::Overflow.into())
    }

    /// Recompute `share_value_e9` from the reserve as it now stands.
    fn refresh_share_value(&mut self, reserve_base: u64, reserve_quote: u64) -> Result<()> {
        self.refresh_share_value_less(reserve_base, reserve_quote, 0)
    }

    /// The same, less what the reserve owes perp traders.
    fn refresh_share_value_less(&mut self, reserve_base: u64, reserve_quote: u64, owed: u64) -> Result<()> {
        self.share_value_e9 = if self.total_shares == 0 || self.price == 0 {
            0
        } else {
            let rv = self.reserve_value(reserve_base, reserve_quote, self.price)?.saturating_sub(owed) as u128;
            u64::try_from(rv * SHARE_SCALE / self.total_shares as u128).unwrap_or(u64::MAX)
        };
        Ok(())
    }

    /// Append the current share value to the history, at most once per NAV_INTERVAL_SECS.
    fn record_nav(&mut self, now_ts: i64) {
        if self.share_value_e9 == 0 {
            return;
        }
        let last = (self.nav_next as usize + NAV_POINTS - 1) % NAV_POINTS;
        if self.nav[last].ts != 0 && now_ts < self.nav[last].ts.saturating_add(NAV_INTERVAL_SECS) {
            return;
        }
        self.nav[self.nav_next as usize] = NavPoint { ts: now_ts, share_value_e9: self.share_value_e9 };
        self.nav_next = ((self.nav_next as usize + 1) % NAV_POINTS) as u8;
    }

    /// Freeze the exit value per share the first time a share is redeemed after the exit window.
    fn freeze_exit_nav(&mut self, reserve_base: u64, reserve_quote: u64) -> Result<()> {
        self.freeze_exit_nav_less(reserve_base, reserve_quote, 0)
    }

    /// The same, less what open perp positions are still owed.
    fn freeze_exit_nav_less(&mut self, reserve_base: u64, reserve_quote: u64, owed: u64) -> Result<()> {
        if self.exit_nav_set {
            return Ok(());
        }
        self.exit_reserve_value = self.reserve_value(reserve_base, reserve_quote, self.exit_price)?.saturating_sub(owed);
        self.exit_total_shares = self.total_shares;
        self.exit_nav_set = true;
        Ok(())
    }

    /// Split `value` (quote base units) into what the reserve can pay: as much as possible in the
    /// preferred asset, the rest in the other at `exit_price`. Never more than the reserve holds;
    /// the shortfall, if any, is not paid. Rounded down.
    fn split_value(&self, value: u64, prefer_base: bool, reserve_quote: u64, reserve_base: u64) -> Result<(u64, u64)> {
        let price = self.exit_price as u128;
        let scale = self.base_scale as u128;
        let base_for = |v: u128| if price == 0 { 0 } else { v * scale / price };
        let value_of_base = |b: u128| b * price / scale;
        let v = value as u128;
        let (q, b) = if prefer_base {
            let b = base_for(v).min(reserve_base as u128);
            let rest = v.saturating_sub(value_of_base(b));
            (rest.min(reserve_quote as u128), b)
        } else {
            let q = v.min(reserve_quote as u128);
            let b = base_for(v - q).min(reserve_base as u128);
            (q, b)
        };
        Ok((q as u64, b as u64))
    }

    fn custody(&self, is_base: bool) -> Pubkey {
        if is_base { self.custody_base } else { self.custody_quote }
    }
    /// Where this pool's legacy ledgers' custody sits. `custody` names the hub's once the pool has moved.
    fn legacy_custody(&self, pool: Pubkey, is_base: bool) -> Pubkey {
        if !self.on_hub() {
            return self.custody(is_base);
        }
        let mint = if is_base { self.base_mint } else { self.quote_mint };
        Pubkey::find_program_address(&[CUSTODY_SEED, pool.as_ref(), mint.as_ref()], &crate::ID).0
    }
    fn reserve(&self, is_base: bool) -> Pubkey {
        if is_base { self.reserve_base } else { self.reserve_quote }
    }
    /// The share of the oracle's confidence charged as spread, in bps. A wider oracle means a wider
    /// quote: uncertainty is priced, not ignored.
    fn conf_term_bps(&self, conf_bps: u16) -> u32 {
        (self.k_conf_bps as u32).saturating_mul(conf_bps as u32) / (BPS as u32)
    }

    /// Inventory skew, in bps, signed. Positive when the reserve holds **less** base than target, so
    /// the mid moves up: buying base from the pool costs more and selling base to it pays more, and
    /// arbitrage refills the depleted side. This is the one thing an AMM curve gave for free, and it
    /// is computed only from the pool's **public** reserves and the public oracle price, so it adds
    /// no information to what an observer already has — unlike a curve, whose per-order fills would
    /// leak the hidden flow of the epoch.
    fn skew_bps(&self, reserve_base: u64, reserve_quote: u64, price: u64) -> Result<i64> {
        if self.k_skew_bps == 0 {
            return Ok(0);
        }
        let base_value = (reserve_base as u128)
            .checked_mul(price as u128)
            .ok_or(PoolError::Overflow)?
            / (self.base_scale as u128);
        let total = base_value
            .checked_add(reserve_quote as u128)
            .ok_or(PoolError::Overflow)?;
        if total == 0 {
            return Ok(0);
        }
        let base_frac_bps = (base_value * (BPS as u128) / total) as i64;
        let gap = (self.target_base_bps as i64) - base_frac_bps;
        Ok(gap * (self.k_skew_bps as i64) / (BPS as i64))
    }

    /// The widening part of the quote plus the magnitude of the skew, for the ceiling check. One
    /// conservative number: if this exceeds `max_spread_bps` the pool refuses to quote at all.
    fn spread_bps_for(&self, conf_bps: u16, reserve_base: u64, reserve_quote: u64, price: u64) -> Result<u16> {
        let total = (self.fee_bps as i64)
            + (self.conf_term_bps(conf_bps) as i64)
            + (self.skew_bps(reserve_base, reserve_quote, price)?.unsigned_abs() as i64);
        u16::try_from(total).map_err(|_| PoolError::Overflow.into())
    }

    /// Everything `refresh_price` checks before it stores an oracle read, given the cluster time:
    /// freshness by `publish_time`, never moving backwards in time, the confidence ceiling and the
    /// spread ceiling. Returns the spread, for the event. Pure, so each refusal is unit-tested.
    fn accept_oracle(&self, o: &OraclePrice, now_ts: i64, reserve_base: u64, reserve_quote: u64) -> Result<u16> {
        require!(price_is_fresh(now_ts, o.publish_time, self.max_price_age_secs), PoolError::StalePrice);
        // Every fresh update in the window is validly signed, so without this a caller could pick
        // whichever recent price suits them, back and forth. Equal is allowed: an idempotent refresh.
        require!(o.publish_time >= self.price_publish_time, PoolError::PriceRegressed);
        require!(o.conf_bps <= self.max_conf_bps, PoolError::WideConfidence);
        // Refuse rather than store a price whose spread would breach the ceiling.
        let spread = self.spread_bps_for(o.conf_bps, reserve_base, reserve_quote, o.price)?;
        require!(spread <= self.max_spread_bps, PoolError::SpreadTooWide);
        Ok(spread)
    }

    /// Whether `settle_epoch` may queue now, given the slot. Pure, so the epoch rules are unit-tested.
    fn settle_readiness(&self, now_slot: u64) -> SettleReadiness {
        let due = self.orders_in_epoch >= self.min_orders.max(1) && now_slot >= self.epoch_start_slot.saturating_add(self.epoch_slots);
        if !due {
            SettleReadiness::NotReady
        } else if self.swaps_pending > 0 {
            SettleReadiness::Close
        } else {
            SettleReadiness::Queue
        }
    }

    /// `swap`'s check: there is a price, and it is still fresh by its own `publish_time`.
    fn require_fresh_price(&self, now_ts: i64) -> Result<()> {
        require!(self.price > 0 && price_is_fresh(now_ts, self.price_publish_time, self.max_price_age_secs), PoolError::StalePrice);
        Ok(())
    }

    /// Ask rounds up and bid rounds down, both in the pool's favour.
    ///
    /// `ask = price · (1 + fee + conf + skew)`, `bid = price · (1 − fee − conf + skew)`: the fee and
    /// the confidence term widen the quote symmetrically, while the skew shifts both sides together,
    /// moving the mid toward the asset the pool is short of.
    fn ask_bid(&self, reserve_base: u64, reserve_quote: u64) -> Result<(u64, u64)> {
        let p = self.price as u128;
        let bps = BPS as i128;
        let widen = (self.fee_bps as i128) + (self.conf_term_bps(self.conf_bps) as i128);
        let skew = self.skew_bps(reserve_base, reserve_quote, self.price)? as i128;

        require!(
            u16::try_from(widen + skew.abs()).map(|t| t <= self.max_spread_bps).unwrap_or(false),
            PoolError::SpreadTooWide
        );

        let ask_num = bps + widen + skew;
        let bid_num = bps - widen + skew;
        // A quote must stay strictly positive and the ask must stay above the bid, or the pool would
        // be paying people to trade with it.
        require!(bid_num > 0 && ask_num > bid_num, PoolError::BadPrice);

        let ask = (p * (ask_num as u128)).div_ceil(bps as u128);
        let bid = p * (bid_num as u128) / (bps as u128);
        require!(bid > 0, PoolError::BadPrice);
        Ok((u64::try_from(ask).map_err(|_| PoolError::Overflow)?, u64::try_from(bid).map_err(|_| PoolError::Overflow)?))
    }
}

#[account]
#[derive(InitSpace)]
pub struct Ledger {
    // Must stay first: ENC_OFFSET points at these two fields.
    pub bal_nonce: u128,
    /// Enc<Mxe, Balances> (quote, base, shares).
    pub bal: [[u8; 32]; 3],
    /// Enc<Shared, Opening> (quote, base, shares, salt, ok) for the owner's x25519 key.
    pub opening_nonce: u128,
    pub opening: [[u8; 32]; 5],
    /// The same opening for the agent's key (the owner's when no delegate is set).
    pub agent_opening_nonce: u128,
    pub agent_opening: [[u8; 32]; 5],
    pub commitment: [u8; 32],
    pub pool: Pubkey,
    pub owner: Pubkey,
    pub x25519: [u8; 32],
    /// Pubkey::default() when there is no delegate.
    pub delegate: Pubkey,
    pub delegate_x25519: [u8; 32],
    pub max_in_quote: u64,
    pub max_in_base: u64,
    pub max_trades_per_day: u16,
    /// The delegate may also move custody into the reserve and back (`provide`).
    pub delegate_can_provide: bool,
    /// Unix day of `trades_today` (the delegate's count only).
    pub day: i64,
    pub trades_today: u16,
    /// The open epoch (pool.epoch + 1 at the time) of the owner's last swap or liquidity move.
    pub swap_epoch: u64,
    pub funded: bool,
    pub pending_since: u64,
    pub pending_quote: u64,
    pub pending_base: u64,
    pub pending_withdraw: u64,
    pub pending_withdraw_base: bool,
    pub pending_withdraw_to: Pubkey,
    pub exited: bool,
    /// Shares an exited owner's opening showed, still to be redeemed (`exit_redeem`).
    pub exit_shares: u64,
    pub bump: u8,
}

impl Ledger {
    fn agent_key(&self) -> [u8; 32] {
        if self.delegate == Pubkey::default() {
            self.x25519
        } else {
            self.delegate_x25519
        }
    }
    /// Who may queue an order on this ledger, and with which caps: the owner (no caps), or the
    /// delegate within its per-trade caps and daily count (and, for liquidity orders, only if the
    /// owner allowed it). `order_pubkey` must be the signer's x25519 key, because the opening goes
    /// back to the key the order was encrypted with.
    fn authorize_order(&mut self, pool: Pubkey, signer: Pubkey, order_pubkey: [u8; 32], now_ts: i64, liquidity: bool) -> Result<(u64, u64)> {
        require_keys_eq!(self.pool, pool, PoolError::WrongAccount);
        require!(self.funded, PoolError::NotFunded);
        require!(self.pending_since == 0, PoolError::Pending);
        require!(!self.exited, PoolError::AlreadyExited);
        if signer == self.owner {
            require!(order_pubkey == self.x25519, PoolError::WrongKey);
            return Ok((u64::MAX, u64::MAX));
        }
        require!(self.delegate != Pubkey::default() && signer == self.delegate, PoolError::NotAuthorized);
        require!(!liquidity || self.delegate_can_provide, PoolError::ProvideNotAllowed);
        require!(order_pubkey == self.delegate_x25519, PoolError::WrongKey);
        let day = now_ts.div_euclid(SECONDS_PER_DAY);
        if self.day != day {
            self.day = day;
            self.trades_today = 0;
        }
        require!(self.trades_today < self.max_trades_per_day, PoolError::DailyLimit);
        self.trades_today += 1;
        Ok((self.max_in_quote, self.max_in_base))
    }

    fn store(&mut self, nonce: u128, bal: [[u8; 32]; 3], owner: (u128, [[u8; 32]; 5]), agent: (u128, [[u8; 32]; 5]), c: [u8; 32]) {
        self.bal_nonce = nonce;
        self.bal = bal;
        self.opening_nonce = owner.0;
        self.opening = owner.1;
        self.agent_opening_nonce = agent.0;
        self.agent_opening = agent.1;
        self.commitment = c;
    }
    fn clear_pending(&mut self) {
        self.pending_since = 0;
        self.pending_quote = 0;
        self.pending_base = 0;
        self.pending_withdraw = 0;
        self.pending_withdraw_base = false;
        self.pending_withdraw_to = Pubkey::default();
    }
}

// ---- accounts: setup and liquidity ---------------------------------------------------------------

#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub base_mint: Box<Account<'info, Mint>>,
    pub quote_mint: Box<Account<'info, Mint>>,
    #[account(
        init, payer = payer, space = 8 + Pool::INIT_SPACE,
        seeds = [POOL_SEED, base_mint.key().as_ref(), quote_mint.key().as_ref()], bump
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [HUB_CUSTODY_SEED, base_mint.key().as_ref()], bump)]
    pub custody_base: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [HUB_CUSTODY_SEED, quote_mint.key().as_ref()], bump)]
    pub custody_quote: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = payer, seeds = [RESERVE_SEED, pool.key().as_ref(), base_mint.key().as_ref()], bump, token::mint = base_mint, token::authority = pool)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = payer, seeds = [RESERVE_SEED, pool.key().as_ref(), quote_mint.key().as_ref()], bump, token::mint = quote_mint, token::authority = pool)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Protocol liquidity. Both reserve accounts are passed: the value per share depends on both.
#[derive(Accounts)]
pub struct Liquidity<'info> {
    pub lp_authority: Signer<'info>,
    #[account(mut, has_one = lp_authority @ PoolError::NotAuthorized)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    /// The LP's own token account for the mint being moved.
    #[account(mut, constraint = lp_token.owner == lp_authority.key() @ PoolError::WrongAccount)]
    pub lp_token: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(mut, seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
}

impl<'info> Liquidity<'info> {
    /// Both reserve balances, after checking they are this pool's.
    fn reserves(&self) -> Result<(u64, u64)> {
        require_keys_eq!(self.reserve_base.key(), self.pool.reserve(true), PoolError::WrongAccount);
        require_keys_eq!(self.reserve_quote.key(), self.pool.reserve(false), PoolError::WrongAccount);
        Ok((self.reserve_base.amount, self.reserve_quote.amount))
    }
    fn side(&self, is_base: bool) -> Result<(AccountInfo<'info>, AccountInfo<'info>)> {
        let reserve = if is_base { &self.reserve_base } else { &self.reserve_quote };
        require_keys_eq!(reserve.key(), self.pool.reserve(is_base), PoolError::WrongAccount);
        require_keys_eq!(self.lp_token.mint, reserve.mint, PoolError::WrongAccount);
        Ok((reserve.to_account_info(), self.lp_token.to_account_info()))
    }
}


#[derive(Accounts)]
#[instruction(params: AmmParams, index: u64)]
pub struct InitAmmPool<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    pub base_mint: Box<Account<'info, Mint>>,
    pub quote_mint: Box<Account<'info, Mint>>,
    #[account(
        init_if_needed, payer = creator, space = 8 + AmmSlot::INIT_SPACE,
        seeds = [AMM_SLOT_SEED, base_mint.key().as_ref(), quote_mint.key().as_ref(), &params.fee_bps.to_le_bytes()], bump
    )]
    pub slot: Box<Account<'info, AmmSlot>>,
    /// The slot's live pool, when replacing it (index > 0); checked in the handler.
    pub prev_pool: Option<Box<Account<'info, Pool>>>,
    #[account(
        init, payer = creator, space = 8 + Pool::INIT_SPACE,
        seeds = [AMM_POOL_SEED, base_mint.key().as_ref(), quote_mint.key().as_ref(), &params.fee_bps.to_le_bytes(), &index.to_le_bytes()], bump
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = creator, space = 8 + AmmConfig::INIT_SPACE, seeds = [AMM_CONFIG_SEED, pool.key().as_ref()], bump)]
    pub amm_config: Box<Account<'info, AmmConfig>>,
    #[account(seeds = [HUB_CUSTODY_SEED, base_mint.key().as_ref()], bump)]
    pub custody_base: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [HUB_CUSTODY_SEED, quote_mint.key().as_ref()], bump)]
    pub custody_quote: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = creator, seeds = [RESERVE_SEED, pool.key().as_ref(), base_mint.key().as_ref()], bump, token::mint = base_mint, token::authority = pool)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = creator, seeds = [RESERVE_SEED, pool.key().as_ref(), quote_mint.key().as_ref()], bump, token::mint = quote_mint, token::authority = pool)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = creator_base.owner == creator.key() && creator_base.mint == base_mint.key() @ PoolError::WrongAccount)]
    pub creator_base: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = creator_quote.owner == creator.key() && creator_quote.mint == quote_mint.key() @ PoolError::WrongAccount)]
    pub creator_quote: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// A curve pool's creator taking liquidity back, to their own token accounts for both mints.
#[derive(Accounts)]
pub struct AmmCreatorLiquidity<'info> {
    pub lp_authority: Signer<'info>,
    #[account(mut, has_one = lp_authority @ PoolError::NotAuthorized)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(has_one = pool @ PoolError::WrongAccount)]
    pub amm_config: Box<Account<'info, AmmConfig>>,
    #[account(mut)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = lp_base.owner == lp_authority.key() && lp_base.mint == pool.base_mint @ PoolError::WrongAccount)]
    pub lp_base: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = lp_quote.owner == lp_authority.key() && lp_quote.mint == pool.quote_mint @ PoolError::WrongAccount)]
    pub lp_quote: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[cfg(feature = "localnet")]
#[derive(Accounts)]
pub struct SetPrice<'info> {
    pub price_authority: Signer<'info>,
    #[account(mut, has_one = price_authority @ PoolError::NotAuthorized)]
    pub pool: Box<Account<'info, Pool>>,
}

/// No signer: `refresh_price` is permissionless. `price_update` is unchecked by Anchor on purpose —
/// `read_pyth_pull` verifies its owning program, feed id and verification level, which is stricter
/// than any account constraint could express.
#[derive(Accounts)]
pub struct RefreshPrice<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: validated in `read_pyth_pull` (owner = Pyth receiver, pinned feed id, Full verification).
    pub price_update: UncheckedAccount<'info>,
    #[account(address = pool.reserve_base @ PoolError::BadParams)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(address = pool.reserve_quote @ PoolError::BadParams)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
}

#[derive(Accounts)]
pub struct InitLedger<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = owner, space = 8 + Ledger::INIT_SPACE, seeds = [LEDGER_SEED, pool.key().as_ref(), owner.key().as_ref()], bump)]
    pub ledger: Box<Account<'info, Ledger>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OwnerLedger<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PoolError::NotAuthorized)]
    pub ledger: Box<Account<'info, Ledger>>,
}

#[derive(Accounts)]
pub struct EnterExitMode<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    pub ledger: Option<Account<'info, Ledger>>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(mut, seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ExitWithdraw<'info> {
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = owner @ PoolError::NotAuthorized, has_one = pool @ PoolError::WrongAccount)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub custody_base: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub custody_quote: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = owner_base.owner == owner.key() && owner_base.mint == pool.base_mint @ PoolError::WrongAccount)]
    pub owner_base: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = owner_quote.owner == owner.key() && owner_quote.mint == pool.quote_mint @ PoolError::WrongAccount)]
    pub owner_quote: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
}

impl<'info> ExitWithdraw<'info> {
    /// Pay `amount` of one asset to the owner: custody first, then the reserve.
    fn pay(&self, is_base: bool, amount: u64) -> Result<()> {
        if amount == 0 {
            return Ok(());
        }
        let p = &self.pool;
        let (custody, reserve, to) = if is_base {
            (&self.custody_base, &self.reserve_base, &self.owner_base)
        } else {
            (&self.custody_quote, &self.reserve_quote, &self.owner_quote)
        };
        require_keys_eq!(custody.key(), p.legacy_custody(p.key(), is_base), PoolError::WrongAccount);
        require_keys_eq!(reserve.key(), p.reserve(is_base), PoolError::WrongAccount);
        let from_custody = amount.min(custody.amount);
        let from_reserve = amount - from_custody;
        // A pool moves to the hub only when settled, so its old custody covers every legacy ledger. Its
        // reserve is owed to others.
        require!(from_reserve == 0 || !p.on_hub(), PoolError::Insolvent);
        require!(from_reserve <= reserve.amount, PoolError::Insolvent);
        let signer = p.signer();
        let seeds = signer.seeds();
        for (from, n) in [(custody, from_custody), (reserve, from_reserve)] {
            if n == 0 {
                continue;
            }
            token::transfer(
                CpiContext::new_with_signer(
                    self.token_program.key(),
                    Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: self.pool.to_account_info() },
                    &[&seeds],
                ),
                n,
            )?;
        }
        Ok(())
    }

    /// Pay `amount` of one asset to the owner from the reserve only (share redemptions).
    fn pay_reserve(&self, is_base: bool, amount: u64) -> Result<()> {
        if amount == 0 {
            return Ok(());
        }
        let p = &self.pool;
        let (reserve, to) = if is_base { (&self.reserve_base, &self.owner_base) } else { (&self.reserve_quote, &self.owner_quote) };
        require_keys_eq!(reserve.key(), p.reserve(is_base), PoolError::WrongAccount);
        let signer = p.signer();
        let seeds = signer.seeds();
        token::transfer(
            CpiContext::new_with_signer(
                self.token_program.key(),
                Transfer { from: reserve.to_account_info(), to: to.to_account_info(), authority: self.pool.to_account_info() },
                &[&seeds],
            ),
            amount,
        )
    }
}

// ---- accounts: queue / callback / comp def, one set per circuit --------------------------------

// `$payer` is passed in (always `payer`) so the field and the call site's seeds share one
// hygiene context: an identifier declared inside a macro_rules body is invisible to tokens
// written at the call site.
macro_rules! queue_accounts {
    ($name:ident, $ix:literal, $offset:ident, $payer:ident, { $($extra:tt)* }) => {
        queue_accounts!($name, $ix, $offset, $payer, [], { $($extra)* });
    };
    // `$arg`: the instruction's arguments after the offset that the accounts' seeds use.
    ($name:ident, $ix:literal, $offset:ident, $payer:ident, [$($arg:ident: $ty:ty),*], { $($extra:tt)* }) => {
        #[queue_computation_accounts($ix, $payer)]
        #[derive(Accounts)]
        #[instruction(computation_offset: u64 $(, $arg: $ty)*)]
        pub struct $name<'info> {
            #[account(mut)]
            pub $payer: Signer<'info>,
            #[account(init_if_needed, space = 9, payer = $payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
            pub sign_pda_account: Account<'info, ArciumSignerAccount>,
            #[account(address = derive_mxe_pda!())]
            pub mxe_account: Box<Account<'info, MXEAccount>>,
            #[account(mut, address = derive_mempool_pda!(mxe_account))]
            /// CHECK: checked by the arcium program.
            pub mempool_account: UncheckedAccount<'info>,
            #[account(mut, address = derive_execpool_pda!(mxe_account))]
            /// CHECK: checked by the arcium program.
            pub executing_pool: UncheckedAccount<'info>,
            #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
            /// CHECK: checked by the arcium program.
            pub computation_account: UncheckedAccount<'info>,
            #[account(address = derive_comp_def_pda!($offset))]
            pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
            #[account(mut, address = derive_cluster_pda!(mxe_account))]
            pub cluster_account: Box<Account<'info, Cluster>>,
            #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
            pub pool_account: Account<'info, FeePool>,
            #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
            pub clock_account: Account<'info, ClockAccount>,
            pub system_program: Program<'info, System>,
            pub arcium_program: Program<'info, Arcium>,
            $($extra)*
        }
    };
}

macro_rules! callback_accounts {
    ($name:ident, $ix:literal, $offset:ident, { $($extra:tt)* }) => {
        #[callback_accounts($ix)]
        #[derive(Accounts)]
        pub struct $name<'info> {
            pub arcium_program: Program<'info, Arcium>,
            #[account(address = derive_comp_def_pda!($offset))]
            pub comp_def_account: Account<'info, ComputationDefinitionAccount>,
            #[account(address = derive_mxe_pda!())]
            pub mxe_account: Account<'info, MXEAccount>,
            /// CHECK: validated by the Arcium program; verify_output reads slot data from it.
            pub computation_account: UncheckedAccount<'info>,
            #[account(address = derive_cluster_pda!(mxe_account))]
            pub cluster_account: Account<'info, Cluster>,
            #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
            /// CHECK: checked by the account constraint.
            pub instructions_sysvar: UncheckedAccount<'info>,
            $($extra)*
        }
    };
}

macro_rules! comp_def_accounts {
    ($name:ident, $ix:literal) => {
        #[init_computation_definition_accounts($ix, payer)]
        #[derive(Accounts)]
        pub struct $name<'info> {
            #[account(mut)]
            pub payer: Signer<'info>,
            #[account(mut, address = derive_mxe_pda!())]
            pub mxe_account: Box<Account<'info, MXEAccount>>,
            #[account(mut)]
            /// CHECK: checked by the arcium program; not initialized yet.
            pub comp_def_account: UncheckedAccount<'info>,
            #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
            /// CHECK: checked by the arcium program.
            pub address_lookup_table: UncheckedAccount<'info>,
            #[account(address = LUT_PROGRAM_ID)]
            /// CHECK: the Address Lookup Table program.
            pub lut_program: UncheckedAccount<'info>,
            pub arcium_program: Program<'info, Arcium>,
            pub system_program: Program<'info, System>,
        }
    };
}

comp_def_accounts!(InitDepositCompDef, "deposit_v2");
comp_def_accounts!(InitSwapCompDef, "swap_v2");
comp_def_accounts!(InitProvideCompDef, "provide_v2");
comp_def_accounts!(InitSettleEpochCompDef, "settle_epoch_v2");
comp_def_accounts!(InitWithdrawCompDef, "withdraw_v2");
comp_def_accounts!(InitSwapAmmCompDef, "swap_amm_v4");
comp_def_accounts!(InitProvideAmmCompDef, "provide_amm_v4");

queue_accounts!(Deposit, "deposit_v2", COMP_DEF_OFFSET_DEPOSIT, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [LEDGER_SEED, pool.key().as_ref(), payer.key().as_ref()], bump = ledger.bump, constraint = ledger.owner == payer.key() @ PoolError::NotAuthorized)]
    pub ledger: Box<Account<'info, Ledger>>,
    /// The owner's token account the deposit comes from.
    #[account(mut)]
    pub source: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub custody: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
});
queue_accounts!(Swap, "swap_v2", COMP_DEF_OFFSET_SWAP, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// The owner's ledger; `payer` is the owner or the ledger's delegate (checked in the handler).
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
});
queue_accounts!(Provide, "provide_v2", COMP_DEF_OFFSET_PROVIDE, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// The owner's ledger; `payer` is the owner or a delegate allowed to provide (checked in the handler).
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
});
queue_accounts!(SwapAmm, "swap_amm_v4", COMP_DEF_OFFSET_SWAP_AMM, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// The owner's ledger; `payer` is the owner or the ledger's delegate (checked in the handler).
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    #[account(has_one = pool @ PoolError::WrongAccount)]
    pub amm_config: Box<Account<'info, AmmConfig>>,
});
queue_accounts!(ProvideAmm, "provide_amm_v4", COMP_DEF_OFFSET_PROVIDE_AMM, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// The owner's ledger; `payer` is the owner or a delegate allowed to provide (checked in the handler).
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
});
queue_accounts!(SettleEpoch, "settle_epoch_v2", COMP_DEF_OFFSET_SETTLE_EPOCH, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
});
queue_accounts!(Withdraw, "withdraw_v2", COMP_DEF_OFFSET_WITHDRAW, payer, {
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [LEDGER_SEED, pool.key().as_ref(), payer.key().as_ref()], bump = ledger.bump, constraint = ledger.owner == payer.key() @ PoolError::NotAuthorized)]
    pub ledger: Box<Account<'info, Ledger>>,
    /// Must belong to the owner: a withdrawal can never be pointed anywhere else.
    #[account(constraint = destination.owner == payer.key() @ PoolError::WrongAccount)]
    pub destination: Box<Account<'info, TokenAccount>>,
});

callback_accounts!(DepositV2Callback, "deposit_v2", COMP_DEF_OFFSET_DEPOSIT, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});
callback_accounts!(SwapV2Callback, "swap_v2", COMP_DEF_OFFSET_SWAP, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});
callback_accounts!(ProvideV2Callback, "provide_v2", COMP_DEF_OFFSET_PROVIDE, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});
callback_accounts!(SwapAmmV4Callback, "swap_amm_v4", COMP_DEF_OFFSET_SWAP_AMM, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});
callback_accounts!(ProvideAmmV4Callback, "provide_amm_v4", COMP_DEF_OFFSET_PROVIDE_AMM, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});
callback_accounts!(SettleEpochV2Callback, "settle_epoch_v2", COMP_DEF_OFFSET_SETTLE_EPOCH, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub custody_base: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub custody_quote: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    #[account(mut)]
    pub hub: Option<Box<Account<'info, Hub>>>,
});
callback_accounts!(WithdrawV2Callback, "withdraw_v2", COMP_DEF_OFFSET_WITHDRAW, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub custody: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
});

// Declared here so the account macros above are in scope.
pub mod perps;
pub use perps::*;
pub mod hub;
pub use hub::*;
pub mod notes;
pub use notes::*;

// ---- events / errors -----------------------------------------------------------------------------

#[event]
pub struct Updated {
    pub ledger: Pubkey,
    pub commitment: [u8; 32],
}

#[event]
pub struct EpochSettled {
    pub epoch: u64,
    pub quote_net_in: bool,
    pub quote_amount: u64,
    pub base_net_in: bool,
    pub base_amount: u64,
    /// The net change in users' shares of the reserve this epoch, and the value per share after it.
    pub shares_net_minted: bool,
    pub shares_amount: u64,
    pub share_value_e9: u64,
}

#[event]
pub struct Withdrawn {
    pub ledger: Pubkey,
    pub ok: bool,
    pub is_base: bool,
    pub amount: u64,
}

/// Emitted on every successful `refresh_price`. Carries no user data: the price, its confidence and
/// the resulting spread are all public by construction (CLAUDE.md rule 3).
#[event]
pub struct PriceRefreshed {
    pub price: u64,
    pub conf_bps: u16,
    pub spread_bps: u16,
    pub posted_slot: u64,
    pub publish_time: i64,
}

#[event]
pub struct LiquidityChanged {
    pub is_base: bool,
    pub amount: u64,
    pub added: bool,
    /// Protocol shares minted (added) or burned.
    pub shares: u64,
}

#[event]
pub struct AmmPoolCreated {
    pub pool: Pubkey,
    pub creator: Pubkey,
    pub index: u64,
    pub fee_bps: u16,
    pub base_amount: u64,
    pub quote_amount: u64,
    pub shares: u64,
    pub lock_until: i64,
    /// The price range; both 0 for full range.
    pub price_min: u64,
    pub price_max: u64,
}

#[event]
pub struct AmmCreatorRemoved {
    pub pool: Pubkey,
    pub shares: u64,
    pub quote: u64,
    pub base: u64,
}

/// The settle's computation failed: ask for it again.
#[event]
pub struct SettleFailed {
    pub epoch: u64,
}
#[event]
pub struct EpochClosing {
    pub epoch: u64,
}

#[event]
pub struct ExitModeEntered {
    pub slot: u64,
}

#[event]
pub struct Exited {
    pub ledger: Pubkey,
    pub quote: u64,
    pub base: u64,
    /// Shares recorded for redemption after the exit window.
    pub shares: u64,
}

#[event]
pub struct Redeemed {
    pub ledger: Pubkey,
    pub shares: u64,
    pub quote: u64,
    pub base: u64,
}

#[error_code]
pub enum PoolError {
    #[msg("The computation was aborted")]
    AbortedComputation,
    #[msg("The pool is in exit mode")]
    ExitMode,
    #[msg("The pool is not in exit mode")]
    NotExitMode,
    #[msg("A request is already pending for this ledger")]
    Pending,
    #[msg("Nothing is pending")]
    NothingPending,
    #[msg("The cluster has not stalled long enough")]
    NotStalled,
    #[msg("The opening does not match the stored commitment")]
    BadOpening,
    #[msg("Already exited")]
    AlreadyExited,
    #[msg("The pool cannot cover this exit")]
    Insolvent,
    #[msg("The ledger has no balance yet")]
    NotFunded,
    #[msg("The order was encrypted to a different key than the signer's")]
    WrongKey,
    #[msg("The pool's flow accumulator is not seeded: settle an epoch first")]
    NotSeeded,
    #[msg("Bad pool parameters")]
    BadParams,
    #[msg("Zero amount")]
    ZeroAmount,
    #[msg("Not authorized")]
    NotAuthorized,
    #[msg("Wrong account")]
    WrongAccount,
    #[msg("Bad delegate")]
    BadDelegate,
    #[msg("The delegate's daily trade limit is reached")]
    DailyLimit,
    #[msg("The price is missing or stale")]
    StalePrice,
    #[msg("The price update is older than the price the pool already holds")]
    PriceRegressed,
    #[msg("Bad price")]
    BadPrice,
    #[msg("The price update account is not a Pyth receiver account, or is malformed")]
    BadFeed,
    #[msg("The price update is for a different feed than this pool prices from")]
    FeedMismatch,
    #[msg("The price update is only partially verified")]
    PartialVerification,
    #[msg("The oracle's confidence interval is too wide to quote against")]
    WideConfidence,
    #[msg("The resulting spread is over the pool's ceiling")]
    SpreadTooWide,
    #[msg("This pool is not configured for that price source")]
    WrongPriceSource,
    #[msg("A stub price source is only allowed on localnet")]
    StubPriceNotAllowed,
    #[msg("A settle is in flight")]
    Settling,
    #[msg("Swaps are still pending")]
    SwapsPending,
    #[msg("The epoch is not ready to settle")]
    EpochNotReady,
    #[msg("The epoch holds orders: liquidity can only be removed between epochs")]
    EpochOpen,
    #[msg("Exit mode: owners have not had their exit window yet")]
    LpExitTooEarly,
    #[msg("Your last swap's epoch has not settled yet")]
    Unsettled,
    #[msg("Overflow")]
    Overflow,
    #[msg("The reserve has no shares or no value yet: the protocol seeds it first")]
    NoReserve,
    #[msg("The delegate is not allowed to move liquidity")]
    ProvideNotAllowed,
    #[msg("Not enough shares")]
    NotEnoughShares,
    #[msg("No shares to redeem")]
    NothingToRedeem,
    #[msg("The creator's liquidity is still locked")]
    Locked,
    #[msg("Wrong pool index for this pair and fee")]
    BadPoolIndex,
    #[msg("The pool at this pair and fee is still live: it must be in exit mode or empty to be replaced")]
    PoolStillLive,
    #[msg("This pool runs perps: settle it with settle_perp_epoch")]
    UsePerpSettle,
    #[msg("Open perp positions may need that liquidity")]
    LockedByPerps,
    #[msg("No position here")]
    NoPosition,
    #[msg("This position was checked for liquidation a moment ago")]
    LiquidationCooldown,
    #[msg("Bad keeper")]
    BadKeeper,
    #[msg("No keeper change is ready to apply")]
    KeeperNotReady,
    #[msg("Bad market")]
    BadMarket,
    #[msg("Perps haven't started on this pool yet: its LPs have until then to leave")]
    PerpsNotStarted,
    #[msg("No parameter change is ready to apply")]
    ParamsNotReady,
    #[msg("Price feeds and the profit cap can't change: open positions rely on them")]
    FixedParam,
    #[msg("This pool's private balances have moved to the hub")]
    MovedToHub,
    #[msg("This pool isn't on the hub")]
    NotOnHub,
    #[msg("This pool is already on the hub")]
    AlreadyOnHub,
    #[msg("Users still hold shares of this pool's reserve")]
    UsersHoldShares,
    #[msg("That balance has nothing left unsettled in this pool")]
    NothingToSettle,
    #[msg("This position account holds a payout that must be collected first")]
    PayoutPending,
    #[msg("This position account holds no payout")]
    NoPayout,
    #[msg("Private transfers are turned off in this build")]
    TransfersDisabled,
    #[msg("This note was already claimed")]
    NoteSpent,
    #[msg("This note has landed, so it stays")]
    NoteLanded,
}

// ---- tests ---------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// A real `PriceUpdateV2`: Pyth's SOL/USD feed, read from devnet account
    /// `HB9yUZ6mchjhWLU7EYxYNPH2Yox4uiJuSYN2KxtZ5i9T` on 2026-12-23. The golden fixture for the
    /// hand-written layout — if Pyth ever changes it, this test is what catches it.
    const GOLDEN: &str = "22f123639d7ef4cdf054f20d5add5750614564ec2b060a7d7bbf56ab8c7a2a8f\
cb141960108c11ee01ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d\
a72fa36201000000112e200000000000f8ffffffdbae2c6b00000000daae2c6b00000000d6c68860010000\
00c261210000000000100efa1f0000000000";

    const SOL_USD: [u8; 32] = [
        0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39,
        0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
    ];

    fn golden() -> Vec<u8> {
        (0..GOLDEN.len() / 2)
            .map(|i| u8::from_str_radix(&GOLDEN[i * 2..i * 2 + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn golden_layout_decodes() {
        let d = golden();
        assert_eq!(d.len(), 134, "PriceUpdateV2 is allocated at the Partial size");
        let o = decode_price_update(&d, &SOL_USD, 6).unwrap();
        // raw price 5_949_829_031 at expo -8 = $59.49829031; in USDC base units (6 dp) that is
        // 5_949_829_031 / 10^(8-6) = 59_498_290 (truncated).
        assert_eq!(o.price, 59_498_290);
        // conf 2_109_457 / 5_949_829_031 = 3.545 bps, rounded up to 4.
        assert_eq!(o.conf_bps, 4);
        assert_eq!(o.posted_slot, 536_481_296);
        assert_eq!(o.publish_time, 1_798_090_459);
    }

    #[test]
    fn rejects_a_different_feed() {
        let mut wrong = SOL_USD;
        wrong[0] ^= 0xff;
        assert!(decode_price_update(&golden(), &wrong, 6).is_err(), "feed id must be pinned");
    }

    #[test]
    fn rejects_partial_verification() {
        let mut d = golden();
        d[price_update_v2::VERIFICATION_LEVEL] = 0; // Partial
        assert!(decode_price_update(&d, &SOL_USD, 6).is_err(), "a partially verified update is not a price");
    }

    #[test]
    fn rejects_a_truncated_account() {
        let d = golden();
        assert!(decode_price_update(&d[..price_update_v2::MIN_LEN - 1], &SOL_USD, 6).is_err());
    }

    #[test]
    fn rejects_a_non_positive_price() {
        let mut d = golden();
        d[price_update_v2::PRICE..price_update_v2::PRICE + 8].copy_from_slice(&0i64.to_le_bytes());
        assert!(decode_price_update(&d, &SOL_USD, 6).is_err());
    }

    /// The conversion must follow the quote mint's decimals, not assume USDC.
    #[test]
    fn scales_to_the_quote_mint_decimals() {
        let d = golden();
        assert_eq!(decode_price_update(&d, &SOL_USD, 8).unwrap().price, 5_949_829_031);
        assert_eq!(decode_price_update(&d, &SOL_USD, 6).unwrap().price, 59_498_290);
        assert_eq!(decode_price_update(&d, &SOL_USD, 2).unwrap().price, 5_949);
    }

    fn pool(fee_bps: u16, k_conf_bps: u16, k_skew_bps: u16, target_base_bps: u16) -> Pool {
        let mut p = Pool::default();
        p.price = 60_000_000; // 60 USDC per SOL, 6 dp
        p.base_scale = 1_000_000_000; // SOL, 9 dp
        p.quote_scale = 1_000_000;
        p.quote_decimals = 6;
        p.fee_bps = fee_bps;
        p.k_conf_bps = k_conf_bps;
        p.k_skew_bps = k_skew_bps;
        p.target_base_bps = target_base_bps;
        p.max_spread_bps = 1_000;
        p
    }

    /// A balanced reserve: 100 SOL and 6_000 USDC at 60 USDC/SOL is 50/50 by value.
    const BALANCED_BASE: u64 = 100_000_000_000;
    const BALANCED_QUOTE: u64 = 6_000_000_000;

    #[test]
    fn flat_fee_reproduces_m1_when_skew_is_off() {
        let p = pool(20, 0, 0, 5_000);
        let (ask, bid) = p.ask_bid(BALANCED_BASE, BALANCED_QUOTE).unwrap();
        assert_eq!(ask, 60_120_000);
        assert_eq!(bid, 59_880_000);
    }

    #[test]
    fn a_balanced_reserve_has_no_skew() {
        let p = pool(20, 0, 5_000, 5_000);
        assert_eq!(p.skew_bps(BALANCED_BASE, BALANCED_QUOTE, p.price).unwrap(), 0);
    }

    /// The property that replaces the AMM curve: when the pool is short of base, **both** sides move
    /// up, so buying base costs more and selling base to the pool pays more.
    #[test]
    fn skew_moves_both_sides_up_when_base_is_drawn_down() {
        let p = pool(20, 0, 1_000, 5_000);
        let (ask0, bid0) = p.ask_bid(BALANCED_BASE, BALANCED_QUOTE).unwrap();
        // Half the base sold off: base is now 1/3 of the reserve by value.
        let (ask1, bid1) = p.ask_bid(BALANCED_BASE / 2, BALANCED_QUOTE * 2).unwrap();
        assert!(ask1 > ask0, "ask must rise: {ask1} !> {ask0}");
        assert!(bid1 > bid0, "bid must rise: {bid1} !> {bid0}");
        assert!(p.skew_bps(BALANCED_BASE / 2, BALANCED_QUOTE * 2, p.price).unwrap() > 0);
    }

    #[test]
    fn skew_moves_both_sides_down_when_base_is_heavy() {
        let p = pool(20, 0, 1_000, 5_000);
        let (ask0, bid0) = p.ask_bid(BALANCED_BASE, BALANCED_QUOTE).unwrap();
        let (ask1, bid1) = p.ask_bid(BALANCED_BASE * 2, BALANCED_QUOTE / 2).unwrap();
        assert!(ask1 < ask0 && bid1 < bid0, "a base-heavy pool should cheapen base");
    }

    #[test]
    fn confidence_widens_the_quote_symmetrically() {
        let mut p = pool(20, 10_000, 0, 5_000);
        p.conf_bps = 30;
        let (ask, bid) = p.ask_bid(BALANCED_BASE, BALANCED_QUOTE).unwrap();
        let (ask0, bid0) = pool(20, 0, 0, 5_000).ask_bid(BALANCED_BASE, BALANCED_QUOTE).unwrap();
        assert!(ask > ask0 && bid < bid0, "a wider oracle must widen both sides");
        assert_eq!(ask - ask0, bid0 - bid, "confidence is symmetric about the mid");
    }

    #[test]
    fn refuses_rather_than_clamps_over_the_ceiling() {
        let mut p = pool(20, 10_000, 0, 5_000);
        p.max_spread_bps = 50;
        p.conf_bps = 500; // 20 + 500 = 520 bps, way over the 50 bps ceiling
        assert!(p.ask_bid(BALANCED_BASE, BALANCED_QUOTE).is_err(), "reject, never clamp");
    }

    /// `ask > bid > 0` must hold across the whole parameter range, or the pool pays people to trade.
    #[test]
    fn ask_stays_above_bid_across_the_range() {
        for fee in [0u16, 1, 20, 100, 500] {
            for k_skew in [0u16, 1_000, 5_000, 10_000] {
                for (rb, rq) in [
                    (BALANCED_BASE, BALANCED_QUOTE),
                    (0, BALANCED_QUOTE),
                    (BALANCED_BASE, 0),
                    (1, 1),
                    (u64::MAX / 1_000_000_000, 1),
                ] {
                    let mut p = pool(fee, 10_000, k_skew, 5_000);
                    p.conf_bps = 10;
                    p.max_spread_bps = 9_999;
                    if let Ok((ask, bid)) = p.ask_bid(rb, rq) {
                        assert!(bid > 0 && ask > bid, "fee={fee} k_skew={k_skew} rb={rb} rq={rq}: {ask} {bid}");
                    }
                }
            }
        }
    }

    // ---- staleness, with the cluster time passed in (no validator needed) ----

    const T: i64 = 1_798_090_459; // the golden update's publish_time

    #[test]
    fn freshness_is_inclusive_at_the_limit_and_refuses_one_past_it() {
        assert!(price_is_fresh(T, T, 60), "age 0");
        assert!(price_is_fresh(T + 60, T, 60), "age == max is still fresh");
        assert!(!price_is_fresh(T + 61, T, 60), "age == max + 1 is stale");
    }

    #[test]
    fn a_publish_time_ahead_of_the_cluster_clock_counts_as_age_zero() {
        assert!(price_is_fresh(T - 5, T, 1), "validator clock drift must not read as stale");
    }

    #[test]
    fn freshness_survives_extreme_inputs() {
        assert!(price_is_fresh(i64::MAX, i64::MIN, u64::MAX), "the widest gap fits u64 without overflowing");
        assert!(!price_is_fresh(i64::MAX, 0, 60));
        assert!(price_is_fresh(0, i64::MAX, 0), "future publish time saturates to age 0");
        assert!(!price_is_fresh(T, 0, 60), "an unset price (publish_time 0) is stale");
    }

    fn pyth_pool(max_age_secs: u64) -> Pool {
        let mut p = pool(20, 10_000, 0, 5_000);
        p.max_price_age_secs = max_age_secs;
        p.max_conf_bps = 100;
        p.max_spread_bps = 1_000;
        p
    }

    fn oracle(publish_time: i64) -> OraclePrice {
        // The golden fixture, decoded, with the publish time overridden.
        OraclePrice { publish_time, ..decode_price_update(&golden(), &SOL_USD, 6).unwrap() }
    }

    fn err_of<T>(r: Result<T>) -> anchor_lang::error::Error {
        match r {
            Ok(_) => panic!("expected an error"),
            Err(e) => e,
        }
    }

    #[test]
    fn refresh_refuses_a_stale_price() {
        let p = pyth_pool(60);
        assert!(p.accept_oracle(&oracle(T), T + 60, BALANCED_BASE, BALANCED_QUOTE).is_ok());
        assert_eq!(err_of(p.accept_oracle(&oracle(T), T + 61, BALANCED_BASE, BALANCED_QUOTE)), PoolError::StalePrice.into());
    }

    /// The attack this closes: post an old, validly signed update into a fresh account. Its
    /// `posted_slot` is brand new, so only `publish_time` shows how old the price is.
    #[test]
    fn a_freshly_posted_old_price_is_stale() {
        let p = pyth_pool(60);
        let mut o = oracle(T - 3_600); // an hour-old price...
        o.posted_slot = u64::MAX; // ...posted just now
        assert_eq!(err_of(p.accept_oracle(&o, T, BALANCED_BASE, BALANCED_QUOTE)), PoolError::StalePrice.into());
    }

    #[test]
    fn refresh_never_moves_the_price_backwards_in_time() {
        let mut p = pyth_pool(60);
        p.price_publish_time = T;
        assert!(p.accept_oracle(&oracle(T), T + 1, BALANCED_BASE, BALANCED_QUOTE).is_ok(), "same update again is fine");
        assert!(p.accept_oracle(&oracle(T + 1), T + 1, BALANCED_BASE, BALANCED_QUOTE).is_ok());
        assert_eq!(err_of(p.accept_oracle(&oracle(T - 1), T + 1, BALANCED_BASE, BALANCED_QUOTE)), PoolError::PriceRegressed.into());
    }

    #[test]
    fn refresh_refuses_a_wide_confidence_and_a_wide_spread() {
        let mut p = pyth_pool(60);
        p.max_conf_bps = 3; // the golden update is 4 bps
        assert_eq!(err_of(p.accept_oracle(&oracle(T), T, BALANCED_BASE, BALANCED_QUOTE)), PoolError::WideConfidence.into());
        let mut p = pyth_pool(60);
        p.max_spread_bps = 20; // fee 20 + conf term 4 = 24
        assert_eq!(err_of(p.accept_oracle(&oracle(T), T, BALANCED_BASE, BALANCED_QUOTE)), PoolError::SpreadTooWide.into());
    }

    /// `swap` measures age from the price's own publish time, not from when it was refreshed, so the
    /// effective limit is `max_price_age_secs`, not twice it.
    #[test]
    fn swap_measures_age_from_publication_not_from_refresh() {
        let mut p = pyth_pool(60);
        p.price_publish_time = T;
        assert!(p.require_fresh_price(T + 60).is_ok());
        assert_eq!(err_of(p.require_fresh_price(T + 61)), PoolError::StalePrice.into());
    }

    #[test]
    fn swap_refuses_when_there_is_no_price_yet() {
        let mut p = pyth_pool(60);
        p.price = 0;
        p.price_publish_time = T;
        assert_eq!(err_of(p.require_fresh_price(T)), PoolError::StalePrice.into());
    }

    #[test]
    fn rejects_another_receiver_account_type() {
        let mut d = golden();
        d[0] ^= 0xff;
        assert_eq!(err_of(decode_price_update(&d, &SOL_USD, 6)), PoolError::BadFeed.into());
    }

    // ---- epoch closing ----

    fn epoch_pool(orders: u32, pending: u32) -> Pool {
        let mut p = Pool::default();
        p.epoch_slots = 150;
        p.epoch_start_slot = 1_000;
        p.orders_in_epoch = orders;
        p.swaps_pending = pending;
        p
    }

    #[test]
    fn an_epoch_is_not_ready_before_its_timer_or_without_an_order() {
        assert_eq!(epoch_pool(3, 0).settle_readiness(1_149), SettleReadiness::NotReady);
        assert_eq!(epoch_pool(0, 0).settle_readiness(9_999), SettleReadiness::NotReady);
        let mut p = epoch_pool(2, 0);
        p.min_orders = 3;
        assert_eq!(p.settle_readiness(9_999), SettleReadiness::NotReady);
    }

    #[test]
    fn a_due_epoch_settles_when_nothing_is_in_flight() {
        assert_eq!(epoch_pool(1, 0).settle_readiness(1_150), SettleReadiness::Queue);
    }

    /// The griefing case: one swap always in flight. A due epoch closes instead of waiting forever.
    #[test]
    fn a_due_epoch_with_swaps_in_flight_closes_to_new_orders() {
        assert_eq!(epoch_pool(5, 1).settle_readiness(1_150), SettleReadiness::Close);
        // ...but an epoch that isn't due never closes, however busy.
        assert_eq!(epoch_pool(5, 1).settle_readiness(1_149), SettleReadiness::NotReady);
    }

    // ---- pool parameters ----

    fn params() -> PoolParams {
        PoolParams {
            fee_bps: 20,
            epoch_slots: 150,
            min_orders: 0,
            stall_slots: perps::MIN_STALL_SLOTS,
            lp_exit_delay_slots: perps::MIN_STALL_SLOTS,
            max_price_age_secs: 15,
            price_source: PRICE_SOURCE_PYTH_PULL,
            expected_feed_id: SOL_USD,
            max_conf_bps: 50,
            k_conf_bps: 10_000,
            k_skew_bps: 1_000,
            target_base_bps: 5_000,
            max_spread_bps: 600,
        }
    }

    #[test]
    fn sane_params_pass() {
        params().check().unwrap(); // worst spread 570 bps, ceiling 600
    }

    #[test]
    fn params_whose_skew_can_breach_the_ceiling_are_refused() {
        // Worst spread = 20 + 50 + 1_000 · 5_000 / 10_000 = 570 bps.
        let mut p = params();
        p.max_spread_bps = 569;
        assert!(p.check().is_err(), "the pool could halt itself under one-sided flow");
        p.max_spread_bps = 570;
        p.check().unwrap();
        // An off-centre target widens the worst case to the far side.
        p.target_base_bps = 8_000;
        assert!(p.check().is_err());
    }

    #[test]
    fn the_lp_cannot_exit_before_owners_have_had_a_stall_period() {
        let mut p = params();
        p.lp_exit_delay_slots = p.stall_slots - 1;
        assert!(p.check().is_err());
    }

    #[test]
    fn a_stall_period_under_the_minimum_is_refused() {
        let short = perps::MIN_STALL_SLOTS - 1;
        // The exit delay stays long enough, so only the stall period can be what is refused.
        assert!(PoolParams { stall_slots: short, ..params() }.check().is_err());
        assert!(AmmParams { stall_slots: short, ..amm_params() }.check().is_err());
        assert!(AmmParams { stall_slots: short + 1, lp_exit_delay_slots: short + 1, ..amm_params() }.check().is_ok());
    }

    #[test]
    fn an_empty_reserve_has_no_skew() {
        let p = pool(20, 0, 5_000, 5_000);
        assert_eq!(p.skew_bps(0, 0, p.price).unwrap(), 0);
    }

    // ---- reserve shares ----

    #[test]
    fn the_first_deposit_mints_one_share_per_unit_of_value() {
        assert_eq!(shares_for_value(6_000_000_000, 0, 0).unwrap(), 6_000_000_000);
        // A reserve left with dust but no shares (everyone burned out) starts over at 1:1.
        assert_eq!(shares_for_value(5, 0, 1_000).unwrap(), 5);
    }

    #[test]
    fn a_later_deposit_mints_at_the_value_per_share_rounded_down() {
        // 1_000 shares backing 1_500 of value: 1.5 per share. 100 of value → 66.67 → 66 shares.
        assert_eq!(shares_for_value(100, 1_000, 1_500).unwrap(), 66);
        // Value per share is never diluted by a deposit: (1_500 + 100) / (1_000 + 66) ≥ 1.5.
        assert!((1_600u128 * 1_000) >= (1_500u128 * 1_066));
    }

    #[test]
    fn burning_rounds_up_and_valuing_rounds_down() {
        // 1.5 per share: taking 100 out burns ceil(66.67) = 67 shares; 67 shares are worth 100.
        assert_eq!(shares_to_burn(100, 1_000, 1_500).unwrap(), 67);
        assert_eq!(value_of_shares(67, 1_000, 1_500).unwrap(), 100);
        assert_eq!(value_of_shares(66, 1_000, 1_500).unwrap(), 99);
        // No shares outstanding: nothing to burn against.
        assert!(shares_to_burn(1, 0, 1_500).is_err());
        assert_eq!(value_of_shares(5, 0, 1_500).unwrap(), 0);
    }

    /// A round trip through the reserve never returns more than went in, whatever the numbers.
    #[test]
    fn a_round_trip_never_profits() {
        for (ts, rv) in [(1u64, 1u64), (1_000, 1_500), (7, 1_000_003), (u32::MAX as u64, 3), (10u64.pow(15), 10u64.pow(15) + 17)] {
            for v in [1u64, 2, 99, 100, 1_000_000, 10u64.pow(12)] {
                // A mint that would pass u64::MAX is refused (Overflow), which is fine: nothing to round-trip.
                let Ok(minted) = shares_for_value(v, ts, rv) else { continue };
                // Holders after the mint: the reserve grew by v and the shares by `minted`.
                let back = value_of_shares(minted, ts + minted, rv + v).unwrap();
                assert!(back <= v, "ts={ts} rv={rv} v={v}: put in {v}, got back {back}");
            }
        }
    }

    #[test]
    fn reserve_value_counts_base_at_the_mid() {
        let p = pool(20, 0, 0, 5_000);
        // 100 SOL at 60 + 6_000 USDC = 12_000 USDC.
        assert_eq!(p.reserve_value(BALANCED_BASE, BALANCED_QUOTE, p.price).unwrap(), 12_000_000_000);
        assert_eq!(p.value_of(false, 7, p.price, false).unwrap(), 7);
        // 1 lamport at 60 USDC/SOL is 0.06 quote units: down to 0, or up to 1.
        assert_eq!(p.value_of(true, 1, p.price, false).unwrap(), 0);
        assert_eq!(p.value_of(true, 1, p.price, true).unwrap(), 1);
        assert!(p.value_of(true, 1, 0, false).is_err(), "no price, no base value");
    }

    #[test]
    fn share_value_follows_the_reserve_and_the_history_keeps_one_point_an_hour() {
        let mut p = pool(20, 0, 0, 5_000);
        p.refresh_share_value(BALANCED_BASE, BALANCED_QUOTE).unwrap();
        assert_eq!(p.share_value_e9, 0, "no shares yet");
        p.total_shares = 12_000_000_000;
        p.refresh_share_value(BALANCED_BASE, BALANCED_QUOTE).unwrap();
        assert_eq!(p.share_value_e9, 1_000_000_000, "1 quote unit per share");
        p.record_nav(T);
        p.record_nav(T + 10); // too soon
        assert_eq!(p.nav_next, 1);
        // The fee lands: the reserve gains 12 USDC, 0.1 %.
        p.refresh_share_value(BALANCED_BASE, BALANCED_QUOTE + 12_000_000).unwrap();
        assert_eq!(p.share_value_e9, 1_001_000_000);
        p.record_nav(T + NAV_INTERVAL_SECS);
        assert_eq!(p.nav_next, 2);
        assert_eq!(p.nav[1].share_value_e9, 1_001_000_000);
        // The ring wraps.
        for i in 2..=NAV_POINTS as i64 {
            p.record_nav(T + i * NAV_INTERVAL_SECS);
        }
        assert_eq!(p.nav_next, 1);
        assert_eq!(p.nav[0].ts, T + NAV_POINTS as i64 * NAV_INTERVAL_SECS);
    }

    #[test]
    fn exit_redemptions_pay_the_preferred_asset_then_the_other_and_never_more_than_the_reserve() {
        let mut p = pool(20, 0, 0, 5_000);
        p.exit_price = 60_000_000;
        // 600 USDC of value, preferring quote, from a reserve with 500 USDC and 10 SOL: 500 USDC and
        // 100 USDC of SOL (1.666… SOL, rounded down).
        assert_eq!(p.split_value(600_000_000, false, 500_000_000, 10_000_000_000).unwrap(), (500_000_000, 1_666_666_666));
        // Preferring base: all 10 SOL is worth exactly 600 USDC.
        assert_eq!(p.split_value(600_000_000, true, 500_000_000, 10_000_000_000).unwrap(), (0, 10_000_000_000));
        // More than the reserve holds: everything, and no more.
        assert_eq!(p.split_value(10_000_000_000, false, 500_000_000, 10_000_000_000).unwrap(), (500_000_000, 10_000_000_000));
        // No exit price: only the asset that needs no conversion.
        p.exit_price = 0;
        assert_eq!(p.split_value(600_000_000, false, 500_000_000, 10_000_000_000).unwrap(), (500_000_000, 0));
    }

    #[test]
    fn the_exit_value_per_share_is_frozen_once() {
        let mut p = pool(20, 0, 0, 5_000);
        p.exit_price = 60_000_000;
        p.total_shares = 12_000_000_000;
        p.freeze_exit_nav(BALANCED_BASE, BALANCED_QUOTE).unwrap();
        assert_eq!((p.exit_reserve_value, p.exit_total_shares), (12_000_000_000, 12_000_000_000));
        p.freeze_exit_nav(0, 0).unwrap();
        assert_eq!(p.exit_reserve_value, 12_000_000_000, "a second call changes nothing");
    }

    #[test]
    fn the_commitment_covers_shares() {
        // Golden, shared with packages/shared/test/shadePool.test.ts (and hashlib.sha3_256).
        let c = commitment(25_000_000, 3_000_000_000, 12_345, (1u128 << 100) + 77);
        assert_eq!(c.iter().map(|b| format!("{b:02x}")).collect::<String>(), "b7a58c0393c3ac7b35c7d804d440dd0eccb6ea09cda00b20f2bbd4023a03d61e");
        assert_ne!(commitment(1, 2, 3, 4), commitment(1, 2, 4, 4));
        assert_ne!(commitment(1, 2, 0, 4), commitment(1, 2, 0, 5));
    }

    // ---- who may queue an order ----

    fn ledger() -> Ledger {
        Ledger {
            bal_nonce: 0,
            bal: [[0; 32]; 3],
            opening_nonce: 0,
            opening: [[0; 32]; 5],
            agent_opening_nonce: 0,
            agent_opening: [[0; 32]; 5],
            commitment: [0; 32],
            pool: Pubkey::new_from_array([1; 32]),
            owner: Pubkey::new_from_array([2; 32]),
            x25519: [3; 32],
            delegate: Pubkey::new_from_array([4; 32]),
            delegate_x25519: [5; 32],
            max_in_quote: 100,
            max_in_base: 10,
            max_trades_per_day: 2,
            delegate_can_provide: false,
            day: 0,
            trades_today: 0,
            swap_epoch: 0,
            funded: true,
            pending_since: 0,
            pending_quote: 0,
            pending_base: 0,
            pending_withdraw: 0,
            pending_withdraw_base: false,
            pending_withdraw_to: Pubkey::default(),
            exited: false,
            exit_shares: 0,
            bump: 0,
        }
    }

    #[test]
    fn the_owner_orders_uncapped_and_the_delegate_within_its_caps() {
        let mut l = ledger();
        let (pool, owner, delegate) = (l.pool, l.owner, l.delegate);
        assert_eq!(l.authorize_order(pool, owner, [3; 32], T, true).unwrap(), (u64::MAX, u64::MAX));
        assert_eq!(l.authorize_order(pool, delegate, [5; 32], T, false).unwrap(), (100, 10));
        assert_eq!(err_of(l.authorize_order(pool, delegate, [3; 32], T, false)), PoolError::WrongKey.into());
        assert_eq!(err_of(l.authorize_order(pool, Pubkey::new_from_array([9; 32]), [5; 32], T, false)), PoolError::NotAuthorized.into());
    }

    #[test]
    fn the_delegate_moves_liquidity_only_if_allowed_and_it_counts_toward_the_day() {
        let mut l = ledger();
        let (pool, delegate) = (l.pool, l.delegate);
        assert_eq!(err_of(l.authorize_order(pool, delegate, [5; 32], T, true)), PoolError::ProvideNotAllowed.into());
        assert_eq!(l.trades_today, 0, "a refused order doesn't use up the day");
        l.delegate_can_provide = true;
        l.authorize_order(pool, delegate, [5; 32], T, true).unwrap();
        l.authorize_order(pool, delegate, [5; 32], T, false).unwrap();
        assert_eq!(err_of(l.authorize_order(pool, delegate, [5; 32], T, true)), PoolError::DailyLimit.into());
        // A new day resets the count.
        l.authorize_order(pool, delegate, [5; 32], T + SECONDS_PER_DAY, true).unwrap();
    }

    // ---- curve pools (v4) ----

    fn amm_params() -> AmmParams {
        AmmParams { fee_bps: 30, epoch_slots: 150, stall_slots: 216_000, lp_exit_delay_slots: 216_000, max_flow_bps: 1_000, creator_lock_secs: 86_400, price_min: 0, price_max: 0 }
    }

    #[test]
    fn amm_params_check() {
        assert!(amm_params().check().is_ok());
        for fee_bps in AMM_FEE_TIERS_BPS {
            assert!(AmmParams { fee_bps, ..amm_params() }.check().is_ok());
        }
        assert!(AmmParams { fee_bps: 31, ..amm_params() }.check().is_err(), "off-tier fee");
        assert!(AmmParams { max_flow_bps: 0, ..amm_params() }.check().is_err());
        assert!(AmmParams { max_flow_bps: MAX_FLOW_BPS_LIMIT + 1, ..amm_params() }.check().is_err());
        assert!(AmmParams { lp_exit_delay_slots: 215_999, ..amm_params() }.check().is_err());
        assert!(AmmParams { creator_lock_secs: -1, ..amm_params() }.check().is_err());
        assert!(AmmParams { price_min: 59_000_000, price_max: 61_000_000, ..amm_params() }.check().is_ok());
        assert!(AmmParams { price_min: 59_000_000, price_max: 59_000_000, ..amm_params() }.check().is_err());
    }

    /// The same cases as amm.test.ts "checks the range".
    #[test]
    fn range_check_matches_the_spec() {
        assert!(check_range(0, 0).is_ok());
        assert!(check_range(59_000_000, 61_000_000).is_ok());
        assert!(check_range(100, 101).is_ok());
        assert!(check_range(0, 61_000_000).is_err());
        assert!(check_range(61_000_000, 59_000_000).is_err());
        assert!(check_range(1_000, 1_009).is_err(), "under 1% wide");
        assert!(check_range(1, 1 << 31).is_err(), "too wide");
        assert!(check_range(1, (1 << 31) - 1).is_ok());
    }

    #[test]
    fn isqrt_is_exact() {
        for n in [0u128, 1, 2, 3, 4, 15, 16, 17, u64::MAX as u128, (1u128 << 127) + 12_345, u128::MAX] {
            let r = isqrt_u128(n);
            assert!(r * r <= n && (r + 1).checked_mul(r + 1).map_or(true, |s| s > n), "{n}");
        }
    }

    /// Golden values shared with amm.test.ts ("golden roots and offsets"): the range math must
    /// agree to the unit.
    #[test]
    fn range_offsets_match_the_spec() {
        const SOL: u64 = 1_000_000_000;
        assert_eq!(range_root(59_000_000, 61_000_000), 286_205_979_913_901);
        assert_eq!(range_root(40_000_000, 80_000_000), 398_065_729_532_860);
        assert_eq!(range_root(1_000, 1_000_000_000_000), 8_901_020_307_485_223_212);
        assert_eq!(range_root(100, 101), 282_878_850_639_999);
        assert_eq!(amm_offsets(50 * SOL, 3_000_000_000, 59_000_000, 61_000_000, SOL).unwrap(), (5_974_894_109_006, 358_443_852_298));
        assert_eq!(amm_offsets(50_000_000, 2_949_000, 40_000_000, 80_000_000, SOL).unwrap(), (269_883_884, 15_266_938));
        assert_eq!(amm_offsets(50 * SOL, 3_000_000_000, 1_000, 1_000_000_000_000, SOL).unwrap(), (389_601_873, 12_320_293));
        assert_eq!(amm_offsets(0, 3_000_000_000, 59_000_000, 61_000_000, SOL).unwrap(), (2_975_204_903_785, 178_487_499_131));
        assert_eq!(amm_offsets(50 * SOL, 0, 59_000_000, 61_000_000, SOL).unwrap(), (2_974_791_651_802, 178_462_707_456));
        assert!(amm_offsets(0, 0, 59_000_000, 61_000_000, SOL).is_err());
        assert_eq!(amm_offsets(50 * SOL, 3_000_000_000, 0, 0, SOL).unwrap(), (0, 0));
        assert!(amm_pricing(u64::MAX - 1, u64::MAX - 1, 1_000_000_000, 1_100_000_000, SOL).is_err(), "past u64");
        // Spot inside the range, at its bounds when a side runs out (the lower one held inside).
        assert_eq!(amm_spot(50 * SOL, 3_000_000_000, 59_000_000, 61_000_000, SOL).unwrap(), 59_991_735);
        assert_eq!(amm_spot(0, 3_000_000_000, 59_000_000, 61_000_000, SOL).unwrap(), 61_000_000);
        assert_eq!(amm_spot(50 * SOL, 0, 59_000_000, 61_000_000, SOL).unwrap(), 59_000_000);
        assert_eq!(amm_spot(50 * SOL, 3_000_000_000, 0, 0, SOL).unwrap(), 60_000_000);
        // A ranged pool mints quote plus base at its opening price.
        let (pb, pq) = amm_pricing(50 * SOL, 3_000_000_000, 59_000_000, 61_000_000, SOL).unwrap();
        assert_eq!(amm_init_shares(50 * SOL, 3_000_000_000, pb, pq).unwrap(), (5_999_586_762, 5_999_586_762 - MIN_LOCKED_SHARES));
    }

    #[test]
    fn range_is_read_from_the_pool() {
        let mut p = Pool { price_source: PRICE_SOURCE_CURVE, ..Default::default() };
        assert_eq!(p.amm_range(), (0, 0), "pools from before ranges are full range");
        p.expected_feed_id[..8].copy_from_slice(&7u64.to_le_bytes());
        p.expected_feed_id[8..16].copy_from_slice(&59_000_000u64.to_le_bytes());
        p.expected_feed_id[16..24].copy_from_slice(&61_000_000u64.to_le_bytes());
        assert_eq!((p.amm_index(), p.amm_range()), (7, (59_000_000, 61_000_000)));
    }

    /// Golden values shared with amm.test.ts ("creation").
    #[test]
    fn amm_init_shares_matches_the_spec() {
        let full = |b: u64, q: u64| amm_init_shares(b, q, b.max(1), q);
        assert_eq!(full(50_000_000_000, 3_000_000_000).unwrap(), (6_000_000_000, 6_000_000_000 - MIN_LOCKED_SHARES));
        assert!(full(0, 1_000_000).is_err());
        assert!(full(1, 0).is_err());
        assert!(full(1, 500).is_err(), "all lock, nothing for the creator");
        assert!(full(1, u64::MAX).is_err(), "overflow");
        assert_eq!(spot_price(3_000_000_000, 50_000_000_000, 1_000_000_000), 60_000_000);
        assert_eq!(spot_price(1, 0, 1_000_000_000), 0);
    }

    #[test]
    fn amm_pro_rata_rounds_down_and_refuses_more_than_exists() {
        assert_eq!(amm_pro_rata(600_000_000, 6_000_000_000, 3_000_000_000, 50_000_000_000).unwrap(), (300_000_000, 5_000_000_000));
        assert_eq!(amm_pro_rata(1, 3, 10, 10).unwrap(), (3, 3));
        assert!(amm_pro_rata(4, 3, 10, 10).is_err());
        assert!(amm_pro_rata(1, 0, 10, 10).is_err());
    }

    #[test]
    fn amm_slot_replacement_rules() {
        let live = Pubkey::new_unique();
        // A new slot takes index 0 only.
        assert!(amm_slot_allows(Pubkey::default(), 0, 0, None).is_ok());
        assert!(amm_slot_allows(Pubkey::default(), 0, 1, None).is_err());
        // A live, funded pool blocks replacement; so does a wrong index or a missing / wrong prev.
        assert!(amm_slot_allows(live, 0, 1, Some((live, false, 5_000))).is_err());
        assert!(amm_slot_allows(live, 0, 1, None).is_err());
        assert!(amm_slot_allows(live, 0, 2, Some((live, true, 5_000))).is_err());
        assert!(amm_slot_allows(live, 0, 1, Some((Pubkey::new_unique(), true, 5_000))).is_err());
        // In exit mode, or emptied down to the locked shares, it can be replaced by the next index.
        assert!(amm_slot_allows(live, 0, 1, Some((live, true, 5_000))).is_ok());
        assert!(amm_slot_allows(live, 0, 1, Some((live, false, MIN_LOCKED_SHARES))).is_ok());
        assert!(amm_slot_allows(live, 3, 4, Some((live, false, MIN_LOCKED_SHARES))).is_ok());
    }

    #[test]
    fn signer_seeds_rederive_each_pool_kind() {
        let (base, quote) = (Pubkey::new_unique(), Pubkey::new_unique());
        let index: u64 = 7;
        let fee: u16 = 30;
        let (amm, amm_bump) = Pubkey::find_program_address(&[AMM_POOL_SEED, base.as_ref(), quote.as_ref(), &fee.to_le_bytes(), &index.to_le_bytes()], &crate::ID);
        let mut p = Pool { base_mint: base, quote_mint: quote, fee_bps: fee, price_source: PRICE_SOURCE_CURVE, bump: amm_bump, ..Default::default() };
        p.expected_feed_id[..8].copy_from_slice(&index.to_le_bytes());
        let signer = p.signer();
        assert_eq!(Pubkey::create_program_address(&signer.seeds(), &crate::ID).unwrap(), amm);

        let (oracle, oracle_bump) = Pubkey::find_program_address(&[POOL_SEED, base.as_ref(), quote.as_ref()], &crate::ID);
        let p = Pool { base_mint: base, quote_mint: quote, fee_bps: fee, price_source: PRICE_SOURCE_PYTH_PULL, bump: oracle_bump, ..Default::default() };
        let signer = p.signer();
        assert_eq!(Pubkey::create_program_address(&signer.seeds(), &crate::ID).unwrap(), oracle);
    }

    #[test]
    fn curve_pools_and_oracle_pools_refuse_each_others_paths() {
        let curve = Pool { price_source: PRICE_SOURCE_CURVE, ..Default::default() };
        let oracle = Pool { price_source: PRICE_SOURCE_PYTH_PULL, ..Default::default() };
        assert!(curve.require_oracle_pool().is_err());
        assert!(curve.require_curve_pool().is_ok());
        assert!(oracle.require_curve_pool().is_err());
        assert!(oracle.require_oracle_pool().is_ok());
    }
}
