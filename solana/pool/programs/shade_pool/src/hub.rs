// The hub: one shielded balance per mint, usable in every pool (README.md § The hub).
//
//   Hub         [b"hub"]                     a singleton, the authority of every hub custody account
//   hub custody [b"hub_custody", mint]       every owner's shielded tokens of one mint
//   Holder      [b"holder", owner]           keys, the delegate and its limits, the one request in flight
//   Balance     [b"balance", mint, owner]    Enc(amount, owed_in, owed_out), openings, commitment
//   LpPosition  [b"lp", pool, owner]         Enc(shares), openings, commitment
//
// The rule everything rests on: hub custody of a mint always equals what the balances of that mint say,
// plus what is claimable, deposits that haven't landed, and settled payouts still waiting in a perp slot
// (perps.rs `collect`), once every open epoch has settled. A pool's tokens cross between the hub and its reserve only at its
// settle, as one net. Until then a balance says how much of it is still in the pool's reserve (`owed_in`)
// and how much it has already spent that is still in the hub (`owed_out`), and `unsettled` says for which
// pool and epoch. A balance is unsettled in at most one pool at a time, so exit mode can always work out
// from one opening which account holds what, and one pool's trouble never reaches the hub's other tokens.
//
// `unsettled` is written by the callback, never when an order is queued: the stored ciphertext still
// carries the previous pool's owed amounts until then, and exit mode must read the two together.
use super::*;
use anchor_lang::Discriminator;
use arcium_client::{
    idl::{arcium::accounts::ComputationAccount, SignatureDomainSeparator},
    utils::signed_message_digest,
};
use solana_falcon512::{Falcon512PreparedPubkey, Falcon512Signature};

pub const HUB_SEED: &[u8] = b"hub";
pub const HUB_CUSTODY_SEED: &[u8] = b"hub_custody";
pub const HOLDER_SEED: &[u8] = b"holder";
pub const BALANCE_SEED: &[u8] = b"balance";
pub const LP_SEED: &[u8] = b"lp";

/// Set in `Pool::price_source` when the pool's custody is the hub's. A bit there, because `Pool`'s layout
/// must not change.
pub const HUB_FLAG: u8 = 0x80;
/// Mints a delegate may have a cap for, and pools it may trade in.
pub const DELEGATE_SLOTS: usize = 4;
/// How long a request must wait, with no callback landing anywhere on the hub, before the whole hub may
/// enter exit mode. A constant, not a parameter: `init_hub` is permissionless.
#[cfg(not(feature = "localnet"))]
pub const HUB_STALL_SLOTS: u64 = 216_000; // about a day
#[cfg(feature = "localnet")]
pub const HUB_STALL_SLOTS: u64 = 60;

pub const PACKED_ONE: u32 = 16 + 32; // Enc<Mxe, Pack<Bal>> and Enc<Mxe, Pack<Shares>>

// ---- state ---------------------------------------------------------------------------------------

#[account]
#[derive(InitSpace, Default)]
pub struct Hub {
    /// The last time a computation for the hub succeeded: proof that the cluster works.
    pub last_callback_slot: u64,
    /// The first and the last failed settle since then; 0 when there is none. A failed request is released,
    /// so without these a cluster that answered everything with a failure could never be shown to be broken.
    /// Only settles count: no user chooses their inputs, so nobody can make one fail.
    pub failing_since: u64,
    pub last_failure_slot: u64,
    pub exit_mode: bool,
    pub exit_mode_slot: u64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq, InitSpace)]
pub struct MintCap {
    pub mint: Pubkey,
    /// The most of this mint one order may spend (or, removing liquidity, take out).
    pub max_in: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct DelegateLimits {
    /// A mint that isn't listed has a cap of zero.
    pub caps: [MintCap; DELEGATE_SLOTS],
    /// The only pools it may trade in. Anyone can create a curve pool at any price, so a delegate free to
    /// choose could be made to sell into a worthless one.
    pub pools: [Pubkey; DELEGATE_SLOTS],
    pub max_trades_per_day: u16,
    /// May also move liquidity.
    pub can_provide: bool,
}

#[account]
#[derive(InitSpace, Default)]
pub struct Holder {
    pub owner: Pubkey,
    pub x25519: [u8; 32],
    /// Pubkey::default() when there is no delegate.
    pub delegate: Pubkey,
    pub delegate_x25519: [u8; 32],
    pub limits: DelegateLimits,
    /// Unix day of `trades_today` (the delegate's count only).
    pub day: i64,
    pub trades_today: u16,
    /// The one request in flight: the slot it was queued at (0 when none), and the pool it is for
    /// (default for a deposit or a withdrawal).
    pub pending_since: u64,
    pub pending_pool: Pubkey,
    /// Its computation account. A callback from any other computation is stale and changes nothing.
    pub pending_computation: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace, Default)]
pub struct Balance {
    // Must stay first: ENC_OFFSET points at these two fields.
    pub bal_nonce: u128,
    /// Enc<Mxe, Pack<Bal>> (amount, owed_in, owed_out).
    pub bal: [[u8; 32]; 1],
    /// Enc<Shared, Pack<BalOpening>> (amount, owed_in, owed_out, salt, ok) for the owner's key.
    pub opening_nonce: u128,
    pub opening: [[u8; 32]; 2],
    /// Enc<Shared, Pack<BalView>> (amount, ok) for the agent's key (the owner's without a delegate).
    pub agent_nonce: u128,
    pub agent_view: [[u8; 32]; 1],
    /// SHA3-256(amount ‖ owed_in ‖ owed_out ‖ salt).
    pub commitment: [u8; 32],
    pub mint: Pubkey,
    pub owner: Pubkey,
    /// The pool and epoch the owed amounts belong to. They are zero once that epoch has settled.
    pub unsettled_pool: Pubkey,
    pub unsettled_epoch: u64,
    /// A deposit whose credit hasn't landed: refunded publicly in hub exit mode.
    pub pending_deposit: u64,
    pub pending_withdraw: u64,
    pub pending_withdraw_to: Pubkey,
    /// Withdrawn, but the destination couldn't take it: `claim` pays it out.
    pub claimable: u64,
    /// The ciphertext exists.
    pub funded: bool,
    /// Paid out in hub exit mode.
    pub exited: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace, Default)]
pub struct LpPosition {
    // Must stay first: ENC_OFFSET points at these two fields.
    pub shares_nonce: u128,
    /// Enc<Mxe, Pack<Shares>>.
    pub shares: [[u8; 32]; 1],
    /// Enc<Shared, Pack<SharesOpening>> (shares, salt, ok) for the owner's key.
    pub opening_nonce: u128,
    pub opening: [[u8; 32]; 1],
    /// Enc<Shared, Pack<BalView>> (shares, ok) for the agent's key.
    pub agent_nonce: u128,
    pub agent_view: [[u8; 32]; 1],
    /// SHA3-256(shares ‖ salt).
    pub commitment: [u8; 32],
    pub pool: Pubkey,
    pub owner: Pubkey,
    pub funded: bool,
    pub exited: bool,
    pub bump: u8,
}

/// SHA3-256(shares_le8 ‖ salt_le16), as the circuits hash it.
pub fn shares_commitment(shares: u64, salt: u128) -> [u8; 32] {
    let mut msg = [0u8; 24];
    msg[..8].copy_from_slice(&shares.to_le_bytes());
    msg[8..].copy_from_slice(&salt.to_le_bytes());
    Sha3_256::digest(msg).into()
}

/// An owner's opening of a balance, for exit mode.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct BalanceOpening {
    pub amount: u64,
    pub owed_in: u64,
    pub owed_out: u64,
    pub salt: u128,
}

// ---- the rules (pure, unit-tested) ---------------------------------------------------------------

/// Where one opened balance's tokens are.
#[derive(Debug, PartialEq, Eq, Clone, Copy, Default)]
pub struct ExitSplit {
    /// The owner's, in hub custody.
    pub from_hub: u64,
    /// The owner's, still in the unsettled pool's reserve.
    pub from_reserve: u64,
    /// The pool's, still in hub custody.
    pub hub_to_reserve: u64,
}

/// Only the net counts: within one epoch an owner may spend what they were just credited, so `owed_in` and
/// `owed_out` can each exceed `amount`. Before the epoch the balance was amount − owed_in + owed_out, all
/// of it in the hub, so the net never takes more than the hub holds for this owner.
pub fn exit_split(o: &BalanceOpening, settled: bool) -> Result<ExitSplit> {
    if settled {
        return Ok(ExitSplit { from_hub: o.amount, ..Default::default() });
    }
    if o.owed_in >= o.owed_out {
        let net = o.owed_in - o.owed_out;
        Ok(ExitSplit { from_hub: o.amount.checked_sub(net).ok_or(PoolError::BadOpening)?, from_reserve: net, hub_to_reserve: 0 })
    } else {
        Ok(ExitSplit { from_hub: o.amount, from_reserve: 0, hub_to_reserve: o.owed_out - o.owed_in })
    }
}

impl Hub {
    pub fn succeeded(&mut self, slot: u64) {
        self.last_callback_slot = slot;
        self.failing_since = 0;
        self.last_failure_slot = 0;
    }
    pub fn settle_failed(&mut self, slot: u64) {
        if self.failing_since == 0 {
            self.failing_since = slot;
        }
        self.last_failure_slot = slot;
    }
}

/// Whether a request that has waited since `since` shows a dead cluster.
pub fn stalled(since: u64, now: u64, stall_slots: u64, last_callback_slot: u64) -> Result<()> {
    require!(since != 0, PoolError::NothingPending);
    require!(now >= since.saturating_add(stall_slots) && last_callback_slot < since, PoolError::NotStalled);
    Ok(())
}

/// A pool may move to the hub when it is idle and its reserve holds no user's shares: legacy ledgers then
/// hold custody claims only, and the old custody accounts hold exactly those.
pub fn check_migration(pool: &Pool, has_perps: bool) -> Result<()> {
    require!(!pool.on_hub(), PoolError::AlreadyOnHub);
    require!(!pool.exit_mode, PoolError::ExitMode);
    require!(pool.flow_seeded, PoolError::NotSeeded);
    require!(pool.between_epochs() && !pool.closing, PoolError::EpochOpen);
    let locked = if pool.is_curve() { MIN_LOCKED_SHARES } else { 0 };
    require!(Some(pool.total_shares) == pool.protocol_shares.checked_add(locked), PoolError::UsersHoldShares);
    require!(!has_perps, PoolError::BadParams);
    Ok(())
}

impl Balance {
    /// Are the owed amounts spent? `pools`: whichever pools the caller passed. None: can't tell, because
    /// the balance's unsettled pool isn't among them.
    pub fn settled(&self, pools: &[Option<(Pubkey, u64)>]) -> Option<bool> {
        if self.unsettled_pool == Pubkey::default() {
            return Some(true);
        }
        pools.iter().flatten().find(|(key, _)| *key == self.unsettled_pool).map(|(_, epoch)| *epoch >= self.unsettled_epoch)
    }

    /// For an order in `pool`: whether the circuit should zero the owed amounts first. None: the balance is
    /// unsettled in another pool, `other`, so the order may not touch it. An error when that pool isn't
    /// passed: nobody may claim it by leaving the account out.
    pub fn reset_or_elsewhere(&self, pool: (Pubkey, u64), other: Option<(Pubkey, u64)>) -> Result<Option<bool>> {
        let settled = self.settled(&[Some(pool), other]).ok_or(PoolError::Unsettled)?;
        Ok((settled || self.unsettled_pool == pool.0).then_some(settled))
    }

    /// The same for an order that needs the balance.
    pub fn reset_for_order(&self, pool: (Pubkey, u64), other: Option<(Pubkey, u64)>) -> Result<bool> {
        Ok(self.reset_or_elsewhere(pool, other)?.ok_or(PoolError::Unsettled)?)
    }

    pub fn check(&self, owner: Pubkey, mint: Pubkey) -> Result<()> {
        require!(self.owner == owner && self.mint == mint, PoolError::WrongAccount);
        Ok(())
    }

    fn open(&self, o: &BalanceOpening) -> Result<()> {
        require!(self.funded && commitment(o.amount, o.owed_in, o.owed_out, o.salt) == self.commitment, PoolError::BadOpening);
        Ok(())
    }

    pub fn land(&mut self, raw: &mut &[u8]) -> Result<()> {
        let mut key = [0u8; 32];
        perps::take_mxe(raw, &mut self.bal_nonce, &mut self.bal)?;
        perps::take_shared(raw, &mut key, &mut self.opening_nonce, &mut self.opening)?;
        perps::take_shared(raw, &mut key, &mut self.agent_nonce, &mut self.agent_view)?;
        self.funded = true;
        Ok(())
    }
}

impl Holder {
    pub fn agent_key(&self) -> [u8; 32] {
        if self.delegate == Pubkey::default() { self.x25519 } else { self.delegate_x25519 }
    }

    fn cap(&self, mint: Pubkey) -> u64 {
        self.limits.caps.iter().find(|c| c.mint == mint).map_or(0, |c| c.max_in)
    }

    /// Who may queue an order in `pool`, and with which caps (quote, base): the owner, uncapped; or the
    /// delegate, in the pools it was given, within its caps and daily count. `order_pubkey` must be the
    /// signer's own key.
    pub fn authorize_order(&mut self, pool: Pubkey, mints: (Pubkey, Pubkey), signer: Pubkey, order_pubkey: [u8; 32], now_ts: i64, liquidity: bool) -> Result<(u64, u64)> {
        require!(self.pending_since == 0, PoolError::Pending);
        if signer == self.owner {
            require!(order_pubkey == self.x25519, PoolError::WrongKey);
            return Ok((u64::MAX, u64::MAX));
        }
        require!(self.delegate != Pubkey::default() && signer == self.delegate, PoolError::NotAuthorized);
        require!(self.limits.pools.contains(&pool), PoolError::NotAuthorized);
        require!(!liquidity || self.limits.can_provide, PoolError::ProvideNotAllowed);
        require!(order_pubkey == self.delegate_x25519, PoolError::WrongKey);
        let day = now_ts.div_euclid(SECONDS_PER_DAY);
        if self.day != day {
            self.day = day;
            self.trades_today = 0;
        }
        require!(self.trades_today < self.limits.max_trades_per_day, PoolError::DailyLimit);
        self.trades_today += 1;
        Ok((self.cap(mints.0), self.cap(mints.1)))
    }

    pub fn begin(&mut self, slot: u64, pool: Pubkey, computation: Pubkey) {
        self.pending_since = slot;
        self.pending_pool = pool;
        self.pending_computation = computation;
    }

    pub fn clear_pending(&mut self) {
        self.pending_since = 0;
        self.pending_pool = Pubkey::default();
        self.pending_computation = Pubkey::default();
    }
}

// ---- the cluster's answers -----------------------------------------------------------------------

/// The verified output of a computation, or `None` for a verified failure.
///
/// Arcium's own check refuses every failure, and a callback that errors leaves its request pending for good.
/// On the hub that would lock an owner out of everything they hold because of one hiccup, with no way out
/// while the cluster works for everyone else. So failures land too: they must carry every node's signature
/// over (Failure ‖ slot ‖ slot counter), which binds them to this computation like a success's.
#[inline(never)]
pub fn answer<O: HasSize + AnchorDeserialize + AnchorSerialize>(output: SignedComputationOutputs<O>, cluster: &Cluster, computation: &UncheckedAccount) -> Result<Option<Vec<u8>>> {
    let SignedComputationOutputs::Failure(sigs) = output else {
        return Ok(Some(output.verify_output_raw(cluster, computation).map_err(|_| PoolError::AbortedComputation)?));
    };
    let digest = {
        let d = computation.try_borrow_data()?;
        require!(*computation.owner == ARCIUM_PROG_ID && d.len() >= COMP_SLOT_AT + 10 && d[..8] == *ComputationAccount::DISCRIMINATOR, PoolError::AbortedComputation);
        // The slot and its counter are next to each other.
        signed_message_digest(&[&[SignatureDomainSeparator::Failure as u8], &d[COMP_SLOT_AT..COMP_SLOT_AT + 8], &d[COMP_SLOT_AT + 8..COMP_SLOT_AT + 10]])
    };
    let n = cluster.cluster_size as usize;
    require!(n > 0 && cluster.falcon_pubkeys.len() == n * FALCON_KEY_LEN && sigs.len() == n * FALCON_SIG_LEN, PoolError::AbortedComputation);
    for (key, sig) in cluster.falcon_pubkeys.chunks_exact(FALCON_KEY_LEN).zip(sigs.chunks_exact(FALCON_SIG_LEN)) {
        // An all-zero key is a node that never submitted one.
        require!(key.iter().any(|&b| b != 0) && falcon_ok(key, sig, &digest), PoolError::AbortedComputation);
    }
    Ok(None)
}

/// Where Arcium's `ComputationAccount` keeps the slot it was queued in (arcium-anchor's SLOT_OFFSET).
const COMP_SLOT_AT: usize = 100;
const FALCON_KEY_LEN: usize = 1024;
const FALCON_SIG_LEN: usize = 666;

/// Its own frame: the key is copied, since it must be aligned.
#[inline(never)]
fn falcon_ok(key: &[u8], sig: &[u8], digest: &[u8]) -> bool {
    let (Ok(key), Ok(sig)) = (<[u8; FALCON_KEY_LEN]>::try_from(key), Falcon512Signature::try_from_slice(sig)) else { return false };
    sig.verify_with_prepared(digest, &Falcon512PreparedPubkey::<false>::from_bytes(key))
}

// ---- orders --------------------------------------------------------------------------------------

pub struct Start {
    max_in_quote: u64,
    max_in_base: u64,
    /// (fresh, reset) for each balance.
    quote: (bool, bool),
    base: (bool, bool),
    /// Perps only: a balance is still settling in another pool, so the order may change neither.
    pub elsewhere: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum OrderKind {
    Swap,
    Liquidity,
    /// Goes through while a balance is settling in another pool: a trader must always be able to close.
    Perp,
}

pub fn settled_to(p: &Option<Box<Account<Pool>>>) -> Option<(Pubkey, u64)> {
    p.as_ref().map(|p| (p.key(), p.epoch))
}

/// What every order on a hub pool checks, and the marks it leaves.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub fn begin_order(
    pool: &mut Account<Pool>,
    hub: &Hub,
    holder: &mut Holder,
    quote: &Balance,
    base: &Balance,
    others: [Option<(Pubkey, u64)>; 2],
    lp_funded: bool,
    signer: Pubkey,
    computation: Pubkey,
    order_pubkey: [u8; 32],
    kind: OrderKind,
) -> Result<Start> {
    let now = Clock::get()?;
    let key = pool.key();
    require!(!hub.exit_mode && !pool.exit_mode, PoolError::ExitMode);
    require!(pool.on_hub(), PoolError::NotOnHub);
    require!(pool.flow_seeded, PoolError::NotSeeded);
    require!(pool.settle_since == 0 && !pool.closing, PoolError::Settling);
    require_keys_neq!(pool.base_mint, pool.quote_mint, PoolError::BadParams);
    quote.check(holder.owner, pool.quote_mint)?;
    base.check(holder.owner, pool.base_mint)?;
    require!(quote.funded || base.funded || lp_funded, PoolError::NotFunded);
    let (max_in_quote, max_in_base) = holder.authorize_order(key, (pool.quote_mint, pool.base_mint), signer, order_pubkey, now.unix_timestamp, kind == OrderKind::Liquidity)?;
    let here = (key, pool.epoch);
    let (rq, rb) = (quote.reset_or_elsewhere(here, others[0])?, base.reset_or_elsewhere(here, others[1])?);
    let elsewhere = rq.is_none() || rb.is_none();
    require!(!elsewhere || kind == OrderKind::Perp, PoolError::Unsettled);
    let start = Start { max_in_quote, max_in_base, quote: (!quote.funded, rq.unwrap_or(false)), base: (!base.funded, rb.unwrap_or(false)), elsewhere };
    holder.begin(now.slot, key, computation);
    pool.orders_in_epoch += 1;
    pool.swaps_pending += 1;
    Ok(start)
}

/// The arguments every order starts with, in the circuits' order.
#[inline(never)]
pub fn order_args(quote: Pubkey, base: Pubkey, lp: Option<Pubkey>, order_pubkey: [u8; 32], order_nonce: u128) -> ArgBuilder {
    let mut args = ArgBuilder::new().packed_account(quote, ENC_OFFSET, PACKED_ONE).packed_account(base, ENC_OFFSET, PACKED_ONE);
    if let Some(lp) = lp {
        args = args.packed_account(lp, ENC_OFFSET, PACKED_ONE);
    }
    args.x25519_pubkey(order_pubkey).plaintext_u128(order_nonce)
}

/// The keys, the flow and the balances' state, which follow the encrypted order.
#[inline(never)]
pub fn state_args(args: ArgBuilder, holder: &Holder, pool: Pubkey, s: &Start) -> ArgBuilder {
    args.x25519_pubkey(holder.x25519)
        .x25519_pubkey(holder.agent_key())
        .packed_account(pool, ENC_OFFSET, FLOW_LEN)
        .plaintext_bool(s.quote.0)
        .plaintext_bool(s.quote.1)
        .plaintext_bool(s.base.0)
        .plaintext_bool(s.base.1)
}

pub fn check_reserves(pool: &Pool, base: &Account<TokenAccount>, quote: &Account<TokenAccount>) -> Result<(u64, u64)> {
    require_keys_eq!(base.key(), pool.reserve(true), PoolError::WrongAccount);
    require_keys_eq!(quote.key(), pool.reserve(false), PoolError::WrongAccount);
    Ok((base.amount, quote.amount))
}

#[inline(never)]
pub fn start_swap(a: &mut HubSwap, order_pubkey: [u8; 32], order_nonce: u128, cts: &[[u8; 32]; 2]) -> Result<ArgumentList> {
    let others = [settled_to(&a.unsettled_quote), settled_to(&a.unsettled_base)];
    let s = begin_order(&mut a.pool, &a.hub, &mut a.holder, &a.balance_quote, &a.balance_base, others, false, a.payer.key(), a.computation_account.key(), order_pubkey, OrderKind::Swap)?;
    let pool = &a.pool;
    pool.require_oracle_pool()?;
    pool.require_fresh_price(Clock::get()?.unix_timestamp)?;
    let (rb, rq) = check_reserves(pool, &a.reserve_base, &a.reserve_quote)?;
    let (ask, bid) = pool.ask_bid(rb, rq)?;
    // The circuit pays out of what it is told the reserve holds: leave out what perps may need.
    let perps = perps::holds(&a.perp_book)?;
    let mut args = order_args(a.balance_quote.key(), a.balance_base.key(), None, order_pubkey, order_nonce).encrypted_bool(cts[0]).encrypted_u64(cts[1]);
    args = state_args(args, &a.holder, pool.key(), &s);
    for v in [ask, bid, pool.base_scale, s.max_in_quote, s.max_in_base, perps.free(false, rq), perps.free(true, rb)] {
        args = args.plaintext_u64(v);
    }
    Ok(args.build())
}

#[inline(never)]
pub fn start_provide(a: &mut HubProvide, order_pubkey: [u8; 32], order_nonce: u128, cts: &[[u8; 32]; 3]) -> Result<ArgumentList> {
    let others = [settled_to(&a.unsettled_quote), settled_to(&a.unsettled_base)];
    let lp = a.lp_position.funded;
    let s = begin_order(&mut a.pool, &a.hub, &mut a.holder, &a.balance_quote, &a.balance_base, others, lp, a.payer.key(), a.computation_account.key(), order_pubkey, OrderKind::Liquidity)?;
    check_lp(&a.lp_position, a.pool.key(), a.holder.owner)?;
    let now = Clock::get()?.unix_timestamp;
    let pool = &a.pool;
    pool.require_oracle_pool()?;
    pool.require_fresh_price(now)?;
    let (rb, rq) = check_reserves(pool, &a.reserve_base, &a.reserve_quote)?;
    let (ask, bid) = pool.ask_bid(rb, rq)?;
    // Shares are worth the reserve less what perp traders are owed, and only what perps can't need may leave.
    let perps = perps::valued(&a.perp_book, pool, now)?;
    let value = pool.reserve_value(rb, rq, pool.price)?.saturating_sub(perps.owed);
    require!(value > 0 && pool.total_shares > 0, PoolError::NoReserve);
    let mut args = order_args(a.balance_quote.key(), a.balance_base.key(), Some(a.lp_position.key()), order_pubkey, order_nonce)
        .encrypted_bool(cts[0])
        .encrypted_bool(cts[1])
        .encrypted_u64(cts[2]);
    args = state_args(args, &a.holder, pool.key(), &s).plaintext_bool(!lp);
    for v in [ask, bid, pool.base_scale, value, pool.total_shares, s.max_in_quote, s.max_in_base, perps.free(false, rq), perps.free(true, rb)] {
        args = args.plaintext_u64(v);
    }
    Ok(args.build())
}

#[inline(never)]
pub fn start_swap_amm(a: &mut HubSwapAmm, order_pubkey: [u8; 32], order_nonce: u128, cts: &[[u8; 32]; 3]) -> Result<ArgumentList> {
    let others = [settled_to(&a.unsettled_quote), settled_to(&a.unsettled_base)];
    let s = begin_order(&mut a.pool, &a.hub, &mut a.holder, &a.balance_quote, &a.balance_base, others, false, a.payer.key(), a.computation_account.key(), order_pubkey, OrderKind::Swap)?;
    let pool = &a.pool;
    pool.require_curve_pool()?;
    let (rb, rq) = check_reserves(pool, &a.reserve_base, &a.reserve_quote)?;
    let (lo, hi) = pool.amm_range();
    let (price_base, price_quote) = amm_pricing(rb, rq, lo, hi, pool.base_scale)?;
    let mut args = order_args(a.balance_quote.key(), a.balance_base.key(), None, order_pubkey, order_nonce)
        .encrypted_bool(cts[0])
        .encrypted_u64(cts[1])
        .encrypted_u64(cts[2]);
    args = state_args(args, &a.holder, pool.key(), &s);
    for v in [price_quote, price_base, rq, rb, pool.fee_bps as u64, a.amm_config.max_flow_bps as u64, s.max_in_quote, s.max_in_base] {
        args = args.plaintext_u64(v);
    }
    Ok(args.build())
}

#[inline(never)]
pub fn start_provide_amm(a: &mut HubProvideAmm, order_pubkey: [u8; 32], order_nonce: u128, cts: &[[u8; 32]; 4]) -> Result<ArgumentList> {
    let others = [settled_to(&a.unsettled_quote), settled_to(&a.unsettled_base)];
    let lp = a.lp_position.funded;
    let s = begin_order(&mut a.pool, &a.hub, &mut a.holder, &a.balance_quote, &a.balance_base, others, lp, a.payer.key(), a.computation_account.key(), order_pubkey, OrderKind::Liquidity)?;
    check_lp(&a.lp_position, a.pool.key(), a.holder.owner)?;
    let pool = &a.pool;
    pool.require_curve_pool()?;
    let (rb, rq) = check_reserves(pool, &a.reserve_base, &a.reserve_quote)?;
    require!(rb > 0 && rq > 0 && pool.total_shares > 0, PoolError::NoReserve);
    let mut args = order_args(a.balance_quote.key(), a.balance_base.key(), Some(a.lp_position.key()), order_pubkey, order_nonce)
        .encrypted_bool(cts[0])
        .encrypted_u64(cts[1])
        .encrypted_u64(cts[2])
        .encrypted_u64(cts[3]);
    args = state_args(args, &a.holder, pool.key(), &s).plaintext_bool(!lp);
    for v in [rq, rb, pool.total_shares, s.max_in_quote, s.max_in_base] {
        args = args.plaintext_u64(v);
    }
    Ok(args.build())
}

/// Records on the hub that the cluster answered, and says whether the answer still matters.
pub fn request_answered(hub: &mut Hub, holder: &Holder, computation: Pubkey, ok: bool) -> Result<bool> {
    if hub.exit_mode {
        return Ok(false);
    }
    if ok {
        hub.succeeded(Clock::get()?.slot);
    }
    Ok(holder.pending_since != 0 && holder.pending_computation == computation)
}

fn check_lp(lp: &LpPosition, pool: Pubkey, owner: Pubkey) -> Result<()> {
    require!(lp.pool == pool && lp.owner == owner, PoolError::WrongAccount);
    Ok(())
}

/// Land an order: both balances, the pool's flow and, for liquidity, the position. `raw` is None when the
/// computation failed: the order never happened. Changes nothing once the pool or the hub is in exit mode, or
/// for a request that was already cleared (`clear_exited_request`).
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub fn land_hub_order(
    pool: &mut Account<Pool>,
    hub: &mut Hub,
    holder: &mut Account<Holder>,
    quote: &mut Balance,
    base: &mut Balance,
    lp: Option<&mut LpPosition>,
    computation: Pubkey,
    raw: Option<&[u8]>,
) -> Result<()> {
    let key = pool.key();
    quote.check(holder.owner, pool.quote_mint)?;
    base.check(holder.owner, pool.base_mint)?;
    if !request_answered(hub, holder, computation, raw.is_some())? {
        return Ok(());
    }
    require_keys_eq!(holder.pending_pool, key, PoolError::WrongAccount);
    holder.clear_pending();
    if pool.exit_mode {
        return Ok(());
    }
    pool.swaps_pending = pool.swaps_pending.saturating_sub(1);
    let Some(mut raw) = raw else {
        emit!(RequestFailed { holder: holder.key() });
        return Ok(());
    };
    let raw = &mut raw;
    quote.land(raw)?;
    base.land(raw)?;
    let p: &mut Pool = pool;
    perps::take_mxe(raw, &mut p.flow_nonce, &mut p.flow)?;
    if let Some(lp) = lp {
        check_lp(lp, key, holder.owner)?;
        let mut reader = [0u8; 32];
        perps::take_mxe(raw, &mut lp.shares_nonce, &mut lp.shares)?;
        perps::take_shared(raw, &mut reader, &mut lp.opening_nonce, &mut lp.opening)?;
        perps::take_shared(raw, &mut reader, &mut lp.agent_nonce, &mut lp.agent_view)?;
        lp.funded = true;
        quote.commitment = AnchorDeserialize::deserialize(raw)?;
        base.commitment = AnchorDeserialize::deserialize(raw)?;
        lp.commitment = AnchorDeserialize::deserialize(raw)?;
    } else {
        quote.commitment = AnchorDeserialize::deserialize(raw)?;
        base.commitment = AnchorDeserialize::deserialize(raw)?;
    }
    // No settle can land while an order is in flight, so this is still the epoch it was queued in.
    for b in [quote, base] {
        b.unsettled_pool = key;
        b.unsettled_epoch = pool.epoch + 1;
    }
    pool.last_callback_slot = Clock::get()?.slot;
    emit!(HubOrderLanded { holder: holder.key(), pool: key });
    Ok(())
}

// ---- deposit, withdraw, claim --------------------------------------------------------------------

pub fn hub_transfer<'info>(token_program: &Program<'info, Token>, hub: &Account<'info, Hub>, from: AccountInfo<'info>, to: AccountInfo<'info>, amount: u64) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[HUB_SEED, &[hub.bump]];
    token::transfer(CpiContext::new_with_signer(token_program.key(), Transfer { from, to, authority: hub.to_account_info() }, &[seeds]), amount)
}

pub fn pool_transfer<'info>(token_program: &Program<'info, Token>, pool: &Account<'info, Pool>, from: AccountInfo<'info>, to: AccountInfo<'info>, amount: u64) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let signer = pool.signer();
    let seeds = signer.seeds();
    token::transfer(CpiContext::new_with_signer(token_program.key(), Transfer { from, to, authority: pool.to_account_info() }, &[&seeds]), amount)
}

/// Settle's transfer from users to the pool, for a hub pool.
pub fn pay_into_reserve<'info>(token_program: &Program<'info, Token>, hub: &Account<'info, Hub>, custody: &Account<'info, TokenAccount>, reserve: &Account<'info, TokenAccount>, amount: u64) -> Result<()> {
    hub_transfer(token_program, hub, custody.to_account_info(), reserve.to_account_info(), amount)
}

fn balance_args(balance: Pubkey, holder: &Holder, fresh: bool, reset: bool, amount: u64) -> ArgumentList {
    ArgBuilder::new()
        .packed_account(balance, ENC_OFFSET, PACKED_ONE)
        .x25519_pubkey(holder.x25519)
        .x25519_pubkey(holder.agent_key())
        .plaintext_bool(fresh)
        .plaintext_bool(reset)
        .plaintext_u64(amount)
        .build()
}

pub fn start_deposit(a: &mut HubDeposit, amount: u64) -> Result<ArgumentList> {
    require!(amount > 0, PoolError::ZeroAmount);
    require!(!a.hub.exit_mode, PoolError::ExitMode);
    require!(a.holder.pending_since == 0, PoolError::Pending);
    let accounts = Transfer { from: a.source.to_account_info(), to: a.custody.to_account_info(), authority: a.payer.to_account_info() };
    token::transfer(CpiContext::new(a.token_program.key(), accounts), amount)?;
    a.balance.pending_deposit = amount;
    a.holder.begin(Clock::get()?.slot, Pubkey::default(), a.computation_account.key());
    // An unsettled balance can take a deposit: the owed amounts just stay as they are.
    let reset = a.balance.settled(&[settled_to(&a.unsettled)]).unwrap_or(false);
    Ok(balance_args(a.balance.key(), &a.holder, !a.balance.funded, reset, amount))
}

/// A deposit whose computation failed is the owner's to `claim` back: its tokens are already in the hub.
pub fn finish_deposit(a: &mut DepositV5Callback, raw: Option<&[u8]>) -> Result<()> {
    require_keys_eq!(a.balance.owner, a.holder.owner, PoolError::WrongAccount);
    if !request_answered(&mut a.hub, &a.holder, a.computation_account.key(), raw.is_some())? {
        return Ok(());
    }
    let Some(mut raw) = raw else {
        a.balance.claimable = a.balance.claimable.checked_add(a.balance.pending_deposit).ok_or(PoolError::Overflow)?;
        a.balance.pending_deposit = 0;
        a.holder.clear_pending();
        emit!(RequestFailed { holder: a.holder.key() });
        return Ok(());
    };
    let raw = &mut raw;
    a.balance.land(raw)?;
    a.balance.commitment = AnchorDeserialize::deserialize(raw)?;
    a.balance.pending_deposit = 0;
    a.holder.clear_pending();
    emit!(BalanceUpdated { balance: a.balance.key() });
    Ok(())
}

pub fn start_withdraw(a: &mut HubWithdraw, amount: u64) -> Result<ArgumentList> {
    require!(amount > 0, PoolError::ZeroAmount);
    require!(!a.hub.exit_mode, PoolError::ExitMode);
    require!(a.holder.pending_since == 0, PoolError::Pending);
    let b = &mut a.balance;
    require!(b.funded, PoolError::NotFunded);
    // Until its epoch settles, part of the balance may still be in a pool's reserve.
    require!(b.settled(&[settled_to(&a.unsettled)]) == Some(true), PoolError::Unsettled);
    b.pending_withdraw = amount;
    b.pending_withdraw_to = a.destination.key();
    a.holder.begin(Clock::get()?.slot, Pubkey::default(), a.computation_account.key());
    Ok(balance_args(b.key(), &a.holder, false, true, amount))
}

/// Can `ai` receive `mint` for `owner` right now? The owner may have closed, frozen or given it away since
/// they asked.
fn can_receive(ai: &AccountInfo, mint: Pubkey, owner: Pubkey) -> bool {
    if *ai.owner != token::ID {
        return false;
    }
    let Ok(d) = ai.try_borrow_data() else { return false };
    match TokenAccount::try_deserialize(&mut &d[..]) {
        Ok(t) => t.mint == mint && t.owner == owner && !t.is_frozen(),
        Err(_) => false,
    }
}

/// Never fails because of the destination. If it did, an owner could stall a request on purpose, and on a
/// quiet day push the whole hub towards exit mode.
pub fn finish_withdraw(a: &mut WithdrawV5Callback, raw: Option<&[u8]>) -> Result<()> {
    require_keys_eq!(a.balance.owner, a.holder.owner, PoolError::WrongAccount);
    if !request_answered(&mut a.hub, &a.holder, a.computation_account.key(), raw.is_some())? {
        return Ok(());
    }
    require_keys_eq!(a.destination.key(), a.balance.pending_withdraw_to, PoolError::WrongAccount);
    require!(a.custody.mint == a.balance.mint && a.custody.owner == a.hub.key(), PoolError::WrongAccount);
    let amount = std::mem::take(&mut a.balance.pending_withdraw);
    a.balance.pending_withdraw_to = Pubkey::default();
    a.holder.clear_pending();
    let Some(mut raw) = raw else {
        emit!(RequestFailed { holder: a.holder.key() });
        return Ok(());
    };
    let ok = raw.last() == Some(&1);
    let raw = &mut raw;
    a.balance.land(raw)?;
    a.balance.commitment = AnchorDeserialize::deserialize(raw)?;
    let paid = ok && can_receive(&a.destination, a.balance.mint, a.balance.owner);
    if paid {
        hub_transfer(&a.token_program, &a.hub, a.custody.to_account_info(), a.destination.to_account_info(), amount)?;
    } else if ok {
        a.balance.claimable = a.balance.claimable.checked_add(amount).ok_or(PoolError::Overflow)?;
    }
    emit!(HubWithdrawn { balance: a.balance.key(), ok, paid, amount });
    Ok(())
}

pub fn pay_claim(a: &mut Claim) -> Result<()> {
    let amount = std::mem::take(&mut a.balance.claimable);
    require!(amount > 0, PoolError::ZeroAmount);
    hub_transfer(&a.token_program, &a.hub, a.custody.to_account_info(), a.destination.to_account_info(), amount)
}

// ---- exit modes ----------------------------------------------------------------------------------

/// One hub pool into exit mode: a request on it stalled, or the whole hub is in exit mode.
///
/// A legacy ledger's request counts only if the cluster has been silent for the whole hub too. Its
/// withdrawal can be made to never land (by closing the destination), and that must not freeze a pool
/// everyone else is using.
pub fn pool_into_exit(a: &mut ExitPool) -> Result<()> {
    let clock = Clock::get()?;
    let pool = &mut a.pool;
    require!(pool.on_hub(), PoolError::NotOnHub);
    require!(!pool.exit_mode, PoolError::ExitMode);
    let mut overdue = true;
    if !a.hub.exit_mode {
        let since = match (&a.holder, &a.ledger, &a.perp_ledger) {
            (Some(h), _, _) => {
                require_keys_eq!(h.pending_pool, pool.key(), PoolError::WrongAccount);
                h.pending_since
            }
            (None, Some(l), _) => {
                require_keys_eq!(l.pool, pool.key(), PoolError::WrongAccount);
                require!(a.hub.last_callback_slot < l.pending_since, PoolError::NotStalled);
                l.pending_since
            }
            (None, None, Some(p)) => {
                require_keys_eq!(p.pool, pool.key(), PoolError::WrongAccount);
                p.liquidating_since
            }
            (None, None, None) => pool.settle_stalled(clock.slot)?,
        };
        stalled(since, clock.slot, pool.stall_slots, pool.last_callback_slot)?;
        overdue = clock.slot >= since.saturating_add(pool.stall_slots.saturating_mul(2));
    }
    pool.exit_mode = true;
    pool.exit_mode_slot = clock.slot;
    pool.exit_price = pool.price;
    perps::freeze(&a.perp_book, pool, clock.unix_timestamp, overdue)?;
    emit!(ExitModeEntered { slot: clock.slot });
    Ok(())
}

/// The cluster is gone: nothing has succeeded anywhere on the hub for `HUB_STALL_SLOTS`, since either a
/// request that is still waiting (`holder`), or the first of a run of failed settles that long. One-way.
/// Every pool may then enter exit mode, and every balance be opened.
pub fn hub_into_exit(a: &mut ExitHub) -> Result<()> {
    let slot = Clock::get()?.slot;
    require!(!a.hub.exit_mode, PoolError::ExitMode);
    let (since, until) = a.holder.as_ref().map_or((a.hub.failing_since, a.hub.last_failure_slot), |h| (h.pending_since, slot));
    stalled(since, until, HUB_STALL_SLOTS, a.hub.last_callback_slot)?;
    a.hub.exit_mode = true;
    a.hub.exit_mode_slot = slot;
    emit!(HubExitModeEntered { slot });
    Ok(())
}

/// Permissionless: an order on a pool in exit mode will never land, so it stops holding up its owner. The
/// balances are as they were before it.
pub fn clear_request(a: &mut ClearExitedRequest) -> Result<()> {
    require!(a.pool.exit_mode, PoolError::NotExitMode);
    require!(a.holder.pending_since != 0 && a.holder.pending_pool == a.pool.key(), PoolError::NothingPending);
    a.holder.clear_pending();
    Ok(())
}

/// A balance left unsettled by a pool now in exit mode: the owner opens it, the tokens that epoch would
/// have moved for it move, and the balance is usable in every other pool again. The opening makes the
/// balance public as of now.
pub fn settle_exited(a: &mut ExitSettleBalance, o: BalanceOpening) -> Result<()> {
    require!(!a.hub.exit_mode, PoolError::ExitMode);
    require!(a.pool.exit_mode, PoolError::NotExitMode);
    require!(a.balance.unsettled_pool == a.pool.key() && a.pool.epoch < a.balance.unsettled_epoch, PoolError::NothingToSettle);
    // A deposit in flight would replace the commitment this opens, with the same owed amounts in it.
    a.balance.open(&o)?;
    let s = exit_split(&o, false)?;
    move_exit_split(&a.token_program, &a.hub, &a.pool, &a.custody, &a.reserve, a.balance.mint, &s, a.custody.to_account_info(), false)?;
    a.balance.unsettled_pool = Pubkey::default();
    a.balance.unsettled_epoch = 0;
    emit!(BalanceUpdated { balance: a.balance.key() });
    Ok(())
}

/// The two transfers between the hub and a pool that never settled, `from_reserve` going to `to`.
#[allow(clippy::too_many_arguments)]
fn move_exit_split<'info>(
    token_program: &Program<'info, Token>,
    hub: &Account<'info, Hub>,
    pool: &Account<'info, Pool>,
    custody: &Account<'info, TokenAccount>,
    reserve: &Account<'info, TokenAccount>,
    mint: Pubkey,
    s: &ExitSplit,
    to: AccountInfo<'info>,
    accept_shortfall: bool,
) -> Result<u64> {
    require_keys_eq!(reserve.key(), pool.reserve(mint == pool.base_mint), PoolError::WrongAccount);
    require_keys_eq!(reserve.mint, mint, PoolError::WrongAccount);
    // The circuits made sure the reserve plus the epoch's inflow covers every payout, but others' inflow
    // is still in the hub until they open their balances. Usually the reserve alone is plenty.
    require!(accept_shortfall || s.from_reserve <= reserve.amount, PoolError::Insolvent);
    let from_reserve = s.from_reserve.min(reserve.amount);
    pool_transfer(token_program, pool, reserve.to_account_info(), to, from_reserve)?;
    hub_transfer(token_program, hub, custody.to_account_info(), reserve.to_account_info(), s.hub_to_reserve)?;
    Ok(from_reserve)
}

/// Hub exit mode: the owner opens a balance and is paid all of it, plus a deposit that never landed. If it
/// is unsettled in a pool, that pool must be in exit mode first (`exit_pool`, open to anyone by then).
/// `accept_shortfall` takes what the pool's reserve has now rather than wait for others to exit.
pub fn withdraw_exited(a: &mut ExitWithdrawBalance, o: BalanceOpening, accept_shortfall: bool) -> Result<()> {
    require!(a.hub.exit_mode, PoolError::NotExitMode);
    require!(!a.balance.exited, PoolError::AlreadyExited);
    let mut paid = std::mem::take(&mut a.balance.pending_deposit);
    let mut from_reserve = 0;
    if a.balance.funded {
        a.balance.open(&o)?;
        let settled = a.balance.settled(&[settled_to(&a.unsettled)]).ok_or(PoolError::Unsettled)?;
        let s = exit_split(&o, settled)?;
        if !settled {
            let pool = a.unsettled.as_ref().ok_or(PoolError::Unsettled)?;
            let reserve = a.reserve.as_ref().ok_or(PoolError::WrongAccount)?;
            require!(pool.exit_mode, PoolError::NotExitMode);
            from_reserve = move_exit_split(&a.token_program, &a.hub, pool, &a.custody, reserve, a.balance.mint, &s, a.destination.to_account_info(), accept_shortfall)?;
        }
        paid = paid.checked_add(s.from_hub).ok_or(PoolError::Overflow)?;
    }
    a.balance.exited = true;
    a.balance.unsettled_pool = Pubkey::default();
    a.balance.unsettled_epoch = 0;
    hub_transfer(&a.token_program, &a.hub, a.custody.to_account_info(), a.destination.to_account_info(), paid)?;
    emit!(BalanceExited { balance: a.balance.key(), amount: paid.saturating_add(from_reserve) });
    Ok(())
}

/// A pool in exit mode, after `lp_exit_delay_slots`: the owner opens an LP position and is paid its shares
/// from the reserve, at the value per share frozen at the first redemption. Both balances must be settled
/// here first: liquidity added in the epoch that never settled is still in the hub.
pub fn redeem_exited(a: &mut ExitRedeemPosition, shares: u64, salt: u128, prefer_base: bool) -> Result<()> {
    require!(a.pool.exit_mode, PoolError::NotExitMode);
    let owner = a.owner.key();
    let key = a.pool.key();
    let slot = Clock::get()?.slot;
    require!(slot >= a.pool.exit_mode_slot.saturating_add(a.pool.lp_exit_delay_slots), PoolError::LpExitTooEarly);
    a.balance_quote.check(owner, a.pool.quote_mint)?;
    a.balance_base.check(owner, a.pool.base_mint)?;
    for b in [&a.balance_quote, &a.balance_base] {
        require!(b.settled(&[Some((key, a.pool.epoch))]) != Some(false), PoolError::Unsettled);
    }
    let lp = &mut a.lp_position;
    require!(!lp.exited, PoolError::AlreadyExited);
    require!(lp.funded && shares_commitment(shares, salt) == lp.commitment, PoolError::BadOpening);
    require!(shares > 0, PoolError::NothingToRedeem);
    lp.exited = true;
    let (rb, rq) = check_reserves(&a.pool, &a.reserve_base, &a.reserve_quote)?;
    let perps = perps::exit_valued(&a.perp_book, &mut a.pool, rb, rq, slot)?;
    let value = value_of_shares(shares, a.pool.exit_total_shares, a.pool.exit_reserve_value)?;
    let (quote, base) = a.pool.split_value(value, prefer_base, perps.free(false, rq), perps.free(true, rb))?;
    pool_transfer(&a.token_program, &a.pool, a.reserve_quote.to_account_info(), a.owner_quote.to_account_info(), quote)?;
    pool_transfer(&a.token_program, &a.pool, a.reserve_base.to_account_info(), a.owner_base.to_account_info(), base)?;
    let p = &mut a.pool;
    p.exit_total_shares = p.exit_total_shares.saturating_sub(shares);
    p.exit_reserve_value = p.exit_reserve_value.saturating_sub(value);
    p.total_shares = p.total_shares.saturating_sub(shares);
    emit!(Redeemed { ledger: a.lp_position.key(), shares, quote, base });
    Ok(())
}

// ---- accounts ------------------------------------------------------------------------------------

#[derive(Accounts)]
pub struct InitHub<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Hub::INIT_SPACE, seeds = [HUB_SEED], bump)]
    pub hub: Box<Account<'info, Hub>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitHubCustody<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(init, payer = payer, seeds = [HUB_CUSTODY_SEED, mint.key().as_ref()], bump, token::mint = mint, token::authority = hub)]
    pub custody: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitHolder<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Holder::INIT_SPACE, seeds = [HOLDER_SEED, owner.key().as_ref()], bump)]
    pub holder: Box<Account<'info, Holder>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitBalance<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(init, payer = owner, space = 8 + Balance::INIT_SPACE, seeds = [BALANCE_SEED, mint.key().as_ref(), owner.key().as_ref()], bump)]
    pub balance: Box<Account<'info, Balance>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitLpPosition<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = owner, space = 8 + LpPosition::INIT_SPACE, seeds = [LP_SEED, pool.key().as_ref(), owner.key().as_ref()], bump)]
    pub lp_position: Box<Account<'info, LpPosition>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OwnerHolder<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PoolError::NotAuthorized)]
    pub holder: Box<Account<'info, Holder>>,
}

#[derive(Accounts)]
pub struct MigratePool<'info> {
    pub lp_authority: Signer<'info>,
    #[account(mut, has_one = lp_authority @ PoolError::NotAuthorized)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [HUB_CUSTODY_SEED, pool.base_mint.as_ref()], bump)]
    pub hub_custody_base: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [HUB_CUSTODY_SEED, pool.quote_mint.as_ref()], bump)]
    pub hub_custody_quote: Box<Account<'info, TokenAccount>>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
}

/// Puts a new pool back on its own custody accounts, so the wind-down path can be tested.
#[cfg(feature = "localnet")]
#[derive(Accounts)]
pub struct MakePoolLegacy<'info> {
    #[account(mut)]
    pub lp_authority: Signer<'info>,
    #[account(mut, has_one = lp_authority @ PoolError::NotAuthorized, has_one = base_mint, has_one = quote_mint)]
    pub pool: Box<Account<'info, Pool>>,
    pub base_mint: Box<Account<'info, Mint>>,
    pub quote_mint: Box<Account<'info, Mint>>,
    #[account(init, payer = lp_authority, seeds = [CUSTODY_SEED, pool.key().as_ref(), base_mint.key().as_ref()], bump, token::mint = base_mint, token::authority = pool)]
    pub custody_base: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = lp_authority, seeds = [CUSTODY_SEED, pool.key().as_ref(), quote_mint.key().as_ref()], bump, token::mint = quote_mint, token::authority = pool)]
    pub custody_quote: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut, has_one = owner @ PoolError::NotAuthorized)]
    pub balance: Box<Account<'info, Balance>>,
    #[account(mut, seeds = [HUB_CUSTODY_SEED, balance.mint.as_ref()], bump)]
    pub custody: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = destination.owner == owner.key() && destination.mint == balance.mint @ PoolError::WrongAccount)]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ExitPool<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// Whose order on this pool stalled. None of this, `ledger` and `perp_ledger`: the pool's settle did.
    pub holder: Option<Box<Account<'info, Holder>>>,
    pub ledger: Option<Box<Account<'info, Ledger>>>,
    /// A position whose liquidation stalled.
    pub perp_ledger: Option<Box<Account<'info, PerpLedger>>>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(mut, seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ExitHub<'info> {
    pub caller: Signer<'info>,
    #[account(mut, seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    /// Whose request is still waiting. Without it, the hub's record of failed settles decides.
    pub holder: Option<Box<Account<'info, Holder>>>,
}

#[derive(Accounts)]
pub struct ClearExitedRequest<'info> {
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
}

#[derive(Accounts)]
pub struct ExitSettleBalance<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = owner @ PoolError::NotAuthorized)]
    pub balance: Box<Account<'info, Balance>>,
    #[account(mut, seeds = [HUB_CUSTODY_SEED, balance.mint.as_ref()], bump)]
    pub custody: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ExitWithdrawBalance<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut, has_one = owner @ PoolError::NotAuthorized)]
    pub balance: Box<Account<'info, Balance>>,
    #[account(mut, seeds = [HUB_CUSTODY_SEED, balance.mint.as_ref()], bump)]
    pub custody: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = destination.owner == owner.key() && destination.mint == balance.mint @ PoolError::WrongAccount)]
    pub destination: Box<Account<'info, TokenAccount>>,
    /// The balance's unsettled pool, if it has one, and that pool's reserve of this mint if the epoch
    /// never settled.
    pub unsettled: Option<Box<Account<'info, Pool>>>,
    #[account(mut)]
    pub reserve: Option<Box<Account<'info, TokenAccount>>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ExitRedeemPosition<'info> {
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = owner @ PoolError::NotAuthorized, has_one = pool @ PoolError::WrongAccount)]
    pub lp_position: Box<Account<'info, LpPosition>>,
    pub balance_quote: Box<Account<'info, Balance>>,
    pub balance_base: Box<Account<'info, Balance>>,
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

comp_def_accounts!(InitHubDepositCompDef, "deposit_v5");
comp_def_accounts!(InitHubWithdrawCompDef, "withdraw_v5");
comp_def_accounts!(InitHubSwapCompDef, "swap_v5");
comp_def_accounts!(InitHubSwapAmmCompDef, "swap_amm_v5");
comp_def_accounts!(InitHubProvideCompDef, "provide_v5");
comp_def_accounts!(InitHubProvideAmmCompDef, "provide_amm_v5");

queue_accounts!(HubDeposit, "deposit_v5", COMP_DEF_OFFSET_HUB_DEPOSIT, payer, {
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut, seeds = [HOLDER_SEED, payer.key().as_ref()], bump = holder.bump)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut, seeds = [BALANCE_SEED, custody.mint.as_ref(), payer.key().as_ref()], bump = balance.bump)]
    pub balance: Box<Account<'info, Balance>>,
    #[account(mut)]
    pub source: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [HUB_CUSTODY_SEED, custody.mint.as_ref()], bump)]
    pub custody: Box<Account<'info, TokenAccount>>,
    /// The balance's unsettled pool. Optional: without it the owed amounts are simply kept.
    pub unsettled: Option<Box<Account<'info, Pool>>>,
    pub token_program: Program<'info, Token>,
});
queue_accounts!(HubWithdraw, "withdraw_v5", COMP_DEF_OFFSET_HUB_WITHDRAW, payer, {
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut, seeds = [HOLDER_SEED, payer.key().as_ref()], bump = holder.bump)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut, seeds = [BALANCE_SEED, destination.mint.as_ref(), payer.key().as_ref()], bump = balance.bump)]
    pub balance: Box<Account<'info, Balance>>,
    #[account(seeds = [HUB_CUSTODY_SEED, destination.mint.as_ref()], bump)]
    pub custody: Box<Account<'info, TokenAccount>>,
    /// Must belong to the owner: a withdrawal can never be pointed anywhere else.
    #[account(constraint = destination.owner == payer.key() @ PoolError::WrongAccount)]
    pub destination: Box<Account<'info, TokenAccount>>,
    /// The balance's unsettled pool, to show that its epoch has settled.
    pub unsettled: Option<Box<Account<'info, Pool>>>,
});
queue_accounts!(HubSwap, "swap_v5", COMP_DEF_OFFSET_HUB_SWAP, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    /// `payer` is its owner or its delegate (checked in the handler).
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    pub balance_quote: Box<Account<'info, Balance>>,
    pub balance_base: Box<Account<'info, Balance>>,
    /// Each balance's unsettled pool, when it is another one, to show that its epoch has settled.
    pub unsettled_quote: Option<Box<Account<'info, Pool>>>,
    pub unsettled_base: Option<Box<Account<'info, Pool>>>,
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
});
queue_accounts!(HubProvide, "provide_v5", COMP_DEF_OFFSET_HUB_PROVIDE, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    /// `payer` is its owner, or a delegate allowed to provide (checked in the handler).
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    pub balance_quote: Box<Account<'info, Balance>>,
    pub balance_base: Box<Account<'info, Balance>>,
    pub lp_position: Box<Account<'info, LpPosition>>,
    /// Each balance's unsettled pool, when it is another one, to show that its epoch has settled.
    pub unsettled_quote: Option<Box<Account<'info, Pool>>>,
    pub unsettled_base: Option<Box<Account<'info, Pool>>>,
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    /// CHECK: the pool's perps book, empty without perps; read by `perps::read_book`.
    #[account(seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: UncheckedAccount<'info>,
});
queue_accounts!(HubSwapAmm, "swap_amm_v5", COMP_DEF_OFFSET_HUB_SWAP_AMM, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    /// `payer` is its owner or its delegate (checked in the handler).
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    pub balance_quote: Box<Account<'info, Balance>>,
    pub balance_base: Box<Account<'info, Balance>>,
    /// Each balance's unsettled pool, when it is another one, to show that its epoch has settled.
    pub unsettled_quote: Option<Box<Account<'info, Pool>>>,
    pub unsettled_base: Option<Box<Account<'info, Pool>>>,
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    #[account(has_one = pool @ PoolError::WrongAccount)]
    pub amm_config: Box<Account<'info, AmmConfig>>,
});
queue_accounts!(HubProvideAmm, "provide_amm_v5", COMP_DEF_OFFSET_HUB_PROVIDE_AMM, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    /// `payer` is its owner, or a delegate allowed to provide (checked in the handler).
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    pub balance_quote: Box<Account<'info, Balance>>,
    pub balance_base: Box<Account<'info, Balance>>,
    pub lp_position: Box<Account<'info, LpPosition>>,
    /// Each balance's unsettled pool, when it is another one, to show that its epoch has settled.
    pub unsettled_quote: Option<Box<Account<'info, Pool>>>,
    pub unsettled_base: Option<Box<Account<'info, Pool>>>,
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
});

callback_accounts!(DepositV5Callback, "deposit_v5", COMP_DEF_OFFSET_HUB_DEPOSIT, {
    #[account(mut)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut)]
    pub balance: Box<Account<'info, Balance>>,
});
callback_accounts!(WithdrawV5Callback, "withdraw_v5", COMP_DEF_OFFSET_HUB_WITHDRAW, {
    #[account(mut)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut)]
    pub balance: Box<Account<'info, Balance>>,
    #[account(mut)]
    pub custody: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    /// CHECK: the owner may have closed it since; `can_receive` decides.
    pub destination: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
});
macro_rules! order_callback {
    ($name:ident, $ix:literal, $offset:ident, { $($extra:tt)* }) => {
        callback_accounts!($name, $ix, $offset, {
            #[account(mut)]
            pub hub: Box<Account<'info, Hub>>,
            #[account(mut)]
            pub holder: Box<Account<'info, Holder>>,
            #[account(mut)]
            pub balance_quote: Box<Account<'info, Balance>>,
            #[account(mut)]
            pub balance_base: Box<Account<'info, Balance>>,
            #[account(mut)]
            pub pool: Box<Account<'info, Pool>>,
            $($extra)*
        });
    };
}
order_callback!(SwapV5Callback, "swap_v5", COMP_DEF_OFFSET_HUB_SWAP, {});
order_callback!(SwapAmmV5Callback, "swap_amm_v5", COMP_DEF_OFFSET_HUB_SWAP_AMM, {});
order_callback!(ProvideV5Callback, "provide_v5", COMP_DEF_OFFSET_HUB_PROVIDE, {
    #[account(mut)]
    pub lp_position: Box<Account<'info, LpPosition>>,
});
order_callback!(ProvideAmmV5Callback, "provide_amm_v5", COMP_DEF_OFFSET_HUB_PROVIDE_AMM, {
    #[account(mut)]
    pub lp_position: Box<Account<'info, LpPosition>>,
});

// ---- events --------------------------------------------------------------------------------------

#[event]
pub struct HubOrderLanded {
    pub holder: Pubkey,
    pub pool: Pubkey,
}
/// The computation failed, and the request was released with nothing changed.
#[event]
pub struct RequestFailed {
    pub holder: Pubkey,
}
#[event]
pub struct BalanceUpdated {
    pub balance: Pubkey,
}
#[event]
pub struct HubWithdrawn {
    pub balance: Pubkey,
    /// The balance covered it.
    pub ok: bool,
    /// The destination took it. If not, it is claimable.
    pub paid: bool,
    pub amount: u64,
}
#[event]
pub struct HubExitModeEntered {
    pub slot: u64,
}
#[event]
pub struct BalanceExited {
    pub balance: Pubkey,
    pub amount: u64,
}
#[event]
pub struct PoolMigrated {
    pub pool: Pubkey,
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: Pubkey = Pubkey::new_from_array([1; 32]);
    const Q: Pubkey = Pubkey::new_from_array([2; 32]);
    const USDC: Pubkey = Pubkey::new_from_array([3; 32]);
    const SOL: Pubkey = Pubkey::new_from_array([4; 32]);

    fn opening(amount: u64, owed_in: u64, owed_out: u64) -> BalanceOpening {
        BalanceOpening { amount, owed_in, owed_out, salt: 7 }
    }
    fn err<T: std::fmt::Debug>(r: Result<T>, e: PoolError) {
        assert_eq!(r.unwrap_err(), e.into());
    }

    #[test]
    fn an_exit_leaves_the_hub_with_exactly_the_other_owners_tokens() {
        // Every way one epoch can go for a balance that began at `start`, all of it in the hub.
        for start in [0u64, 5, 100] {
            for owed_in in [0u64, 3, 100, 250] {
                for owed_out in 0..=(start + owed_in) {
                    let o = opening(start + owed_in - owed_out, owed_in, owed_out);
                    let s = exit_split(&o, false).unwrap();
                    assert_eq!(s.from_hub + s.from_reserve, o.amount, "the owner gets all of it");
                    assert_eq!(s.from_hub + s.hub_to_reserve, start, "the hub gives up exactly what it held");
                    assert_eq!(owed_out + s.from_reserve, owed_in + s.hub_to_reserve, "the reserve moves by the net");
                }
            }
        }
    }

    #[test]
    fn a_settled_balance_is_all_in_the_hub_whatever_its_owed_fields_say() {
        assert_eq!(exit_split(&opening(10, 8, 3), true).unwrap(), ExitSplit { from_hub: 10, ..Default::default() });
        err(exit_split(&opening(1, 8, 3), false), PoolError::BadOpening);
    }

    #[test]
    fn owed_amounts_reset_once_their_epoch_settled_and_other_pools_wait_until_then() {
        let mut b = Balance::default();
        assert!(b.reset_for_order((P, 4), None).unwrap(), "never traded");
        b.unsettled_pool = P;
        b.unsettled_epoch = 5;
        // The same pool, the same epoch: the owed amounts add up.
        assert!(!b.reset_for_order((P, 4), None).unwrap());
        // The same pool, a later epoch.
        assert!(b.reset_for_order((P, 5), None).unwrap());
        // Another pool: only with proof that the first has settled.
        err(b.reset_for_order((Q, 9), None), PoolError::Unsettled);
        err(b.reset_for_order((Q, 9), Some((P, 4))), PoolError::Unsettled);
        err(b.reset_for_order((Q, 9), Some((SOL, 99))), PoolError::Unsettled);
        assert!(b.reset_for_order((Q, 9), Some((P, 5))).unwrap());
    }

    #[test]
    fn only_a_balance_shown_to_be_unsettled_elsewhere_reads_so() {
        let mut b = Balance { unsettled_pool: P, unsettled_epoch: 5, ..Default::default() };
        assert_eq!(b.reset_or_elsewhere((Q, 9), Some((P, 4))).unwrap(), None);
        assert_eq!(b.reset_or_elsewhere((Q, 9), Some((P, 5))).unwrap(), Some(true));
        assert_eq!(b.reset_or_elsewhere((P, 4), None).unwrap(), Some(false), "unsettled here");
        err(b.reset_or_elsewhere((Q, 9), None), PoolError::Unsettled);
        err(b.reset_or_elsewhere((Q, 9), Some((SOL, 9))), PoolError::Unsettled);
        b.unsettled_pool = Pubkey::default();
        assert_eq!(b.reset_or_elsewhere((Q, 9), None).unwrap(), Some(true));
    }

    #[test]
    fn a_delegate_trades_only_in_its_pools_within_its_caps_and_daily_count() {
        let (owner, agent) = (Pubkey::new_from_array([8; 32]), Pubkey::new_from_array([9; 32]));
        let mut h = Holder { owner, x25519: [1; 32], delegate: agent, delegate_x25519: [2; 32], ..Default::default() };
        h.limits.caps[0] = MintCap { mint: USDC, max_in: 50 };
        h.limits.pools[0] = P;
        h.limits.max_trades_per_day = 2;
        let mints = (USDC, SOL);
        assert_eq!(h.authorize_order(Q, mints, owner, [1; 32], 0, true).unwrap(), (u64::MAX, u64::MAX));
        err(h.authorize_order(Q, mints, agent, [2; 32], 0, false), PoolError::NotAuthorized);
        err(h.authorize_order(P, mints, agent, [1; 32], 0, false), PoolError::WrongKey);
        err(h.authorize_order(P, mints, agent, [2; 32], 0, true), PoolError::ProvideNotAllowed);
        err(h.authorize_order(P, mints, SOL, [2; 32], 0, false), PoolError::NotAuthorized);
        assert_eq!(h.authorize_order(P, mints, agent, [2; 32], 0, false).unwrap(), (50, 0), "a mint without a cap can't be spent");
        h.authorize_order(P, mints, agent, [2; 32], 0, false).unwrap();
        err(h.authorize_order(P, mints, agent, [2; 32], 0, false), PoolError::DailyLimit);
        h.authorize_order(P, mints, agent, [2; 32], SECONDS_PER_DAY, false).unwrap();
        h.pending_since = 1;
        err(h.authorize_order(P, mints, owner, [1; 32], 0, false), PoolError::Pending);
    }

    #[test]
    fn no_delegate_means_the_default_key_and_pool_open_nothing() {
        let mut h = Holder { owner: P, x25519: [1; 32], ..Default::default() };
        err(h.authorize_order(Pubkey::default(), (USDC, SOL), Pubkey::default(), [0; 32], 0, false), PoolError::NotAuthorized);
        assert_eq!(h.agent_key(), [1; 32]);
    }

    #[test]
    fn a_pool_migrates_only_when_idle_and_without_users_shares() {
        let idle = Pool { flow_seeded: true, total_shares: 500, protocol_shares: 500, price_source: PRICE_SOURCE_PYTH_PULL, ..Default::default() };
        check_migration(&idle, false).unwrap();
        err(check_migration(&idle, true), PoolError::BadParams);
        err(check_migration(&Pool { total_shares: 501, ..idle.clone() }, false), PoolError::UsersHoldShares);
        err(check_migration(&Pool { orders_in_epoch: 1, ..idle.clone() }, false), PoolError::EpochOpen);
        err(check_migration(&Pool { swaps_pending: 1, ..idle.clone() }, false), PoolError::EpochOpen);
        err(check_migration(&Pool { settle_since: 1, ..idle.clone() }, false), PoolError::EpochOpen);
        err(check_migration(&Pool { closing: true, ..idle.clone() }, false), PoolError::EpochOpen);
        err(check_migration(&Pool { exit_mode: true, ..idle.clone() }, false), PoolError::ExitMode);
        err(check_migration(&Pool { price_source: PRICE_SOURCE_PYTH_PULL | HUB_FLAG, ..idle.clone() }, false), PoolError::AlreadyOnHub);
        // A curve pool also has the shares nobody owns.
        let curve = Pool { price_source: PRICE_SOURCE_CURVE, ..idle };
        err(check_migration(&curve, false), PoolError::UsersHoldShares);
        check_migration(&Pool { total_shares: 500 + MIN_LOCKED_SHARES, ..curve }, false).unwrap();
    }

    #[test]
    fn the_hub_flag_changes_nothing_else_about_a_pool() {
        for source in [PRICE_SOURCE_STUB, PRICE_SOURCE_PYTH_PULL, PRICE_SOURCE_CURVE] {
            let plain = Pool { price_source: source, ..Default::default() };
            let hub = Pool { price_source: source | HUB_FLAG, ..Default::default() };
            assert!(!plain.on_hub() && hub.on_hub());
            assert_eq!((hub.source(), hub.is_curve()), (source, plain.is_curve()));
            assert_eq!(hub.signer().seeds(), plain.signer().seeds());
        }
    }

    #[test]
    fn exit_mode_needs_a_stalled_request_and_a_silent_cluster() {
        stalled(100, 150, 50, 99).unwrap();
        err(stalled(0, 150, 50, 0), PoolError::NothingPending);
        err(stalled(100, 149, 50, 99), PoolError::NotStalled);
        err(stalled(100, 150, 50, 100), PoolError::NotStalled);
    }

    #[test]
    fn a_failed_settle_can_be_retried_and_only_failures_all_day_long_open_exit_mode() {
        let mut p = Pool { flow_seeded: true, orders_in_epoch: 1, settle_since: 50, stall_slots: 100, last_callback_slot: 40, ..Default::default() };
        let mut h = Hub { last_callback_slot: 40, ..Default::default() };
        err(settle_gate(&mut p, 60), PoolError::Settling);
        p.settle_failed(60);
        h.settle_failed(60);
        // One failure and then silence shows nothing: a retry might land.
        err(p.settle_stalled(u64::MAX), PoolError::NotStalled);
        err(stalled(h.failing_since, h.last_failure_slot, HUB_STALL_SLOTS, 40), PoolError::NotStalled);
        // A retry gets the whole window to answer, however late it comes.
        assert_eq!(settle_gate(&mut p, 1_000).unwrap(), Some(false));
        err(settle_gate(&mut p, 1_001), PoolError::Settling);
        err(p.settle_stalled(1_099), PoolError::NotStalled);
        assert_eq!(p.settle_stalled(1_100).unwrap(), 1_000);
        // It failed too, a window after the first.
        p.settle_failed(1_005);
        h.settle_failed(60 + HUB_STALL_SLOTS);
        assert_eq!(p.settle_stalled(1_006).unwrap(), 60);
        stalled(h.failing_since, h.last_failure_slot, HUB_STALL_SLOTS, 40).unwrap();
        h.succeeded(2_000);
        err(stalled(h.failing_since, h.last_failure_slot, HUB_STALL_SLOTS, 2_000), PoolError::NothingPending);
        // Nothing is waiting: a stale failure changes nothing.
        let mut idle = Pool::default();
        idle.settle_failed(9);
        assert!(!idle.closing && idle.exit_mode_slot == 0);
    }

    #[test]
    fn commitments_match_the_circuits_layout() {
        let mut msg = 9u64.to_le_bytes().to_vec();
        msg.extend(5u128.to_le_bytes());
        assert_eq!(shares_commitment(9, 5), <[u8; 32]>::from(Sha3_256::digest(&msg)));
    }
}
